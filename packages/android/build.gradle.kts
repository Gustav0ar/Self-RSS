buildscript {
    dependencies {
        // Hilt 2.61 supports Kotlin metadata up to 2.4.x; bump to 2.5.0 once Hilt ships kotlin-metadata-jvm >= 2.4.
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.21")
    }
}

plugins {
    id("com.android.application") version "9.5.3" apply false
    id("com.android.test") version "9.5.3" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.4.21" apply false
    id("org.jetbrains.kotlin.plugin.serialization") version "2.4.21" apply false
    id("com.google.dagger.hilt.android") version "2.61" apply false
    id("com.google.devtools.ksp") version "2.3.15" apply false
    // 1.5 adds support for the AGP 9.x line used by this app.
    id("androidx.baselineprofile") version "1.5.0" apply false
}
