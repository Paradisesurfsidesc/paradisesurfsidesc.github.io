/**
 *  Paradise UV Controller — Downstairs
 *  Version: 1.0.0 — 2026-11-27
 *
 *  Mirrors the downstairs HVAC operating state to the UV air-treatment system.
 *  UV turns ON whenever the Main Floor Ecobee leaves idle (heating, cooling, or
 *  fan-only), and turns OFF as soon as the thermostat returns to idle.
 *
 *  Devices:
 *    Ecobee Main Floor (device 3) — thermostat operating state source
 *    HVAC - UV System - Downstairs — switch output
 */

definition(
    name:        "Paradise UV Controller — Downstairs",
    namespace:   "paradise",
    author:      "David Taylor",
    description: "Turns the downstairs UV air-treatment system on/off with the Main Floor HVAC.",
    category:    "Convenience",
    iconUrl:     "",
    iconX2Url:   "",
    singleInstance: true
)

preferences {
    page(name: "mainPage")
}

def mainPage() {
    dynamicPage(name: "mainPage", title: "Paradise UV Controller — Downstairs", install: true, uninstall: true) {

        section("Thermostat") {
            input "thermostat", "capability.thermostat",
                  title: "Main Floor Ecobee (device 3)", required: true
        }

        section("UV System") {
            input "uvSwitch", "capability.switch",
                  title: "HVAC - UV System - Downstairs", required: true
        }

        section("Status") {
            paragraph state.uiMsg ?: "Ready."
        }

        section("Logging") {
            input "enableLogging", "bool", title: "Enable debug logging", defaultValue: true
        }
    }
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

def installed() {
    log.info "Paradise UV Controller installed"
    initialize()
}

def updated() {
    log.info "Paradise UV Controller updated"
    unsubscribe()
    initialize()
}

def uninstalled() {
    log.info "Paradise UV Controller uninstalled"
    unsubscribe()
}

def initialize() {
    if (!thermostat) { logWarn "No thermostat configured — aborting"; return }
    subscribe(thermostat, "thermostatOperatingState", operatingStateHandler)
    // Sync immediately in case the HVAC is already running when this installs/updates
    syncUV(thermostat.currentThermostatOperatingState)
    logInfo "Subscribed to ${thermostat.displayName} — UV will follow HVAC state"
}

// ─── Event handler ────────────────────────────────────────────────────────────

def operatingStateHandler(evt) {
    logDebug "thermostatOperatingState → ${evt.value}"
    syncUV(evt.value)
}

// ─── Core logic ───────────────────────────────────────────────────────────────

private void syncUV(String operatingState) {
    if (!uvSwitch) return
    boolean hvacRunning = (operatingState != null && operatingState != "idle")
    boolean uvIsOn = (uvSwitch.currentSwitch == "on")

    if (hvacRunning && !uvIsOn) {
        uvSwitch.on()
        uiInfo("UV ON — HVAC ${operatingState}")
        logInfo "UV ON (HVAC state: ${operatingState})"
    } else if (!hvacRunning && uvIsOn) {
        uvSwitch.off()
        uiInfo("UV OFF — HVAC idle")
        logInfo "UV OFF (HVAC idle)"
    } else {
        logDebug "No change needed — HVAC: ${operatingState}, UV: ${uvSwitch.currentSwitch}"
    }
}

// ─── Logging helpers ──────────────────────────────────────────────────────────

private void uiInfo(String msg) { state.uiMsg = msg; logInfo msg }
private void logInfo(String msg)  { log.info  "[UVController] ${msg}" }
private void logWarn(String msg)  { log.warn  "[UVController] ${msg}" }
private void logDebug(String msg) { if (enableLogging) log.debug "[UVController] ${msg}" }
