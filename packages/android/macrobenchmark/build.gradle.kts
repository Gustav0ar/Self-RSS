plugins {
    id("com.android.test")
    id("androidx.baselineprofile")
}

android {
    namespace = "com.selffeed.android.macrobenchmark"
    compileSdk {
        version = release(37) {
            minorApiLevel = 1
        }
    }

    defaultConfig {
        minSdk = 26
        targetSdk = 37
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        buildConfigField("String", "TARGET_PACKAGE", "\"com.selffeed.android\"")
    }

    buildFeatures.buildConfig = true
    buildTypes {
        create("performanceTest") {
            isDebuggable = true
            matchingFallbacks += listOf("release")
            buildConfigField("String", "TARGET_PACKAGE", "\"com.selffeed.android.performancetest\"")
        }
    }

    targetProjectPath = ":app"

    testOptions.managedDevices.localDevices {
        create("pixel6Api31") {
            device = "Pixel 6"
            apiLevel = 31
            // AOSP images provide the rooted environment required for
            // reproducible Baseline Profile generation in CI.
            systemImageSource = "aosp"
        }
        create("pixel6Api37Atd") {
            device = "Pixel 6"
            apiLevel = 37
            systemImageSource = "google-atd"
        }
    }
}

val baselineProfileDevice = providers.gradleProperty("baselineProfileDevice").orNull ?: "pixel6Api31"

baselineProfile {
    managedDevices += baselineProfileDevice
    useConnectedDevices = false
}

dependencies {
    implementation("com.squareup.okhttp3:mockwebserver3:5.5.1")
    implementation("androidx.benchmark:benchmark-macro-junit4:1.5.0")
    implementation("androidx.profileinstaller:profileinstaller:1.4.1")
    implementation("androidx.test.ext:junit:1.3.0")
    implementation("androidx.test.uiautomator:uiautomator:2.4.1")
}
