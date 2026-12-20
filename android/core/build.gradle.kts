// Platform-free code shared by the app and the JVM tests: generated protocol types, the sync
// core (outbox, connection state, catch-up) and test fakes. No Android dependencies, so the
// scenario runner and protocol tests run as plain JUnit on the JVM.
plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
}

kotlin {
    jvmToolchain(17)
    compilerOptions {
        allWarningsAsErrors = true
    }
}

dependencies {
    api(libs.kotlinx.serialization.json)
    testImplementation(libs.junit)
    testImplementation(libs.snakeyaml)
}

tasks.test {
    // The shared folders at the repository root.
    val repoRoot = rootProject.projectDir.parentFile
    systemProperty("confidence.repoRoot", repoRoot.absolutePath)
    inputs.dir(repoRoot.resolve("scenarios")).withPropertyName("scenarios")
    inputs.dir(repoRoot.resolve("schema/examples")).withPropertyName("examples")
    testLogging {
        events("failed")
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}
