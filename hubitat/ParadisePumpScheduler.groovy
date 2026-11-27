/**
 *  Paradise Pump Speed Scheduler
 *  Version: 1.2.0
 *
 *  Controls ZEN16 pump speed relays based on Santee Cooper time-of-use peak hours
 *  and season (Summer: April-October / Winter: November-March).
 *
 *  Devices:
 *    Relay 1 (device 85) = Speed 2 · 2000 RPM  (peak hours both seasons)
 *    Relay 2 (device 86) = Speed 3 · 3000 RPM  (off-peak performance window)
 *    Heater  (device 11) = Qubino NO relay      (ON = heater allowed to run)
 *
 *  Summer Schedule (April 1 – October 31):
 *    00:00 – 15:00  → Speed 3
 *    15:00 – 18:15  → Speed 2 only  (Santee Cooper peak 3–6 PM)
 *    18:15 – 23:00  → Speed 3
 *    23:00 – 00:00  → Speed 2 (night)
 *
 *  Winter Schedule (November 1 – March 31):
 *    00:00 – 06:00  → Speed 2
 *    06:00 – 09:15  → Speed 2  (Santee Cooper peak 6–9 AM)
 *    09:15 – 10:00  → Speed 2
 *    10:00 – 18:00  → Speed 3
 *    18:00 – 00:00  → Speed 2
 *    Any time       → Force Speed 3 if outside air ≤ freeze threshold or pool water ≤ water threshold
 *
 *  Heater:
 *    Peak start → heater off (state saved)
 *    Peak end   → heater restored only if it was on when peak started
 *
 *  Future hooks for ORP, pH, flow meter override are marked with TODO comments.
 */

definition(
    name:        "Paradise Pump Scheduler",
    namespace:   "paradise",
    author:      "Paradise Automation",
    description: "Manages ZEN16 pump speed relays and heater around Santee Cooper peak hours by season.",
    category:    "Convenience",
    iconUrl:     "",
    iconX2Url:   ""
)

preferences {
    page(name: "mainPage")
}

def mainPage() {
    dynamicPage(name: "mainPage", title: "Paradise Pump Scheduler", install: true, uninstall: true) {

        section("Pump Relays") {
            input "relay1", "capability.switch", title: "Relay 1 — Speed 2 (2000 RPM)", required: true
            input "relay2", "capability.switch", title: "Relay 2 — Speed 3 (3000 RPM)", required: true
        }

        section("Heater") {
            input "heater",     "capability.switch",                 title: "Heater relay (Qubino — ON = runs)", required: true
            input "poolTempIn", "capability.temperatureMeasurement", title: "Pool Temp - In sensor",             required: false
        }

        section("Freeze Protection") {
            paragraph "Outside air temperature is polled every 15 minutes from the Paradise weather station. Pool water temperature is read live from the pool sensor. Speed 3 is forced whenever either drops to or below the threshold."
            input "freezeAirThreshold",   "decimal", title: "Outside air freeze threshold (°F)", defaultValue: 35, required: false
            input "freezeWaterThreshold", "decimal", title: "Pool water freeze threshold (°F)",  defaultValue: 38, required: false
        }

        section("Season Dates") {
            paragraph "Summer: April 1 – October 31  (Santee Cooper peak 3:00–6:00 PM)\nWinter: November 1 – March 31  (Santee Cooper peak 6:00–9:00 AM, Speed 3 window 10:00 AM–6:00 PM)"
        }

        section("Status") {
            paragraph state.freezeProtect ? "⚠️ FREEZE PROTECTION ACTIVE" : (state.uiMsg ?: "Ready.")
        }

        section("Logging") {
            input "enableLogging", "bool", title: "Enable debug logging", defaultValue: true
        }
    }
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

def installed() {
    log.info "Paradise Pump Scheduler installed"
    initialize()
}

def updated() {
    log.info "Paradise Pump Scheduler updated"
    unsubscribe()
    unschedule()
    initialize()
}

def uninstalled() {
    log.info "Paradise Pump Scheduler uninstalled — unscheduling all jobs"
    unsubscribe()
    unschedule()
}

def initialize() {
    logDebug "Initializing schedules"

    if (state.heaterWasOn  == null) state.heaterWasOn  = false
    if (state.freezeProtect == null) state.freezeProtect = false

    // ── Midnight ───────────────────────────────────────────────────────────────
    schedule("0 0 0 * * ?", "summerMidnight")
    schedule("0 0 0 * * ?", "winterMidnight")

    // ── Summer schedules (April–October) ──────────────────────────────────────
    schedule("0 0 15 * * ?",  "summerPeakStart")   // 3:00 PM — peak starts
    schedule("0 15 18 * * ?", "summerPeakEnd")      // 6:15 PM — peak ends
    schedule("0 0 23 * * ?",  "summerNight")        // 11:00 PM — night speed

    // ── Winter schedules (November–March) ─────────────────────────────────────
    schedule("0 0 6 * * ?",   "winterPeakStart")   // 6:00 AM  — peak starts
    schedule("0 15 9 * * ?",  "winterPeakEnd")     // 9:15 AM  — peak ends
    schedule("0 0 10 * * ?",  "winterHighSpeed")   // 10:00 AM — Speed 3 window opens
    schedule("0 0 18 * * ?",  "winterLowSpeed")    // 6:00 PM  — Speed 3 window closes

    // ── Season transition handlers ─────────────────────────────────────────────
    schedule("0 1 0 1 4 ?",  "transitionToSummer")   // April 1 at 00:01
    schedule("0 1 0 1 11 ?", "transitionToWinter")   // November 1 at 00:01

    // ── Freeze protection ─────────────────────────────────────────────────────
    // Outside air: poll Paradise weather API every 15 min
    // Pool water:  subscribe to poolTempIn device directly
    schedule("0 0/15 * * * ?", "pollWeatherTemp")
    if (poolTempIn) subscribe(poolTempIn, "temperature", waterTempHandler)

    applyCurrentSchedule()
    runIn(5, "pollWeatherTemp")  // immediate first poll after init
}

// ─── Season helpers ───────────────────────────────────────────────────────────

def isSummer() {
    def month = new Date().month + 1  // Java month is 0-indexed
    return (month >= 4 && month <= 10)
}

def isWinter() {
    return !isSummer()
}

// ─── Scheduled handlers ───────────────────────────────────────────────────────

def summerMidnight() {
    if (!isSummer()) { logDebug "summerMidnight: winter — skipping"; return }
    logDebug "Summer midnight — Speed 3"
    if (!state.freezeProtect) speed3On()
}

def winterMidnight() {
    if (!isWinter()) { logDebug "winterMidnight: summer — skipping"; return }
    logDebug "Winter midnight — Speed 2"
    if (!state.freezeProtect) speed2On()
}

def summerPeakStart() {
    if (!isSummer()) { logDebug "summerPeakStart: winter — skipping"; return }
    logInfo "Summer peak start (3:00 PM) — Speed 2, heater off"
    saveHeaterState()
    speed2On()
    heaterOff()
}

def summerPeakEnd() {
    if (!isSummer()) { logDebug "summerPeakEnd: winter — skipping"; return }
    logInfo "Summer peak end (6:15 PM) — Speed 3, heater restored"
    if (!state.freezeProtect) speed3On()
    restoreHeater()
}

def summerNight() {
    if (!isSummer()) { logDebug "summerNight: winter — skipping"; return }
    logInfo "Summer night (11:00 PM) — Speed 2"
    if (!state.freezeProtect) speed2On()
}

def winterPeakStart() {
    if (!isWinter()) { logDebug "winterPeakStart: summer — skipping"; return }
    logInfo "Winter peak start (6:00 AM) — Speed 2, heater off"
    saveHeaterState()
    speed2On()
    heaterOff()
}

def winterPeakEnd() {
    if (!isWinter()) { logDebug "winterPeakEnd: summer — skipping"; return }
    logInfo "Winter peak end (9:15 AM) — Speed 2, heater restored (Speed 3 at 10:00 AM)"
    if (!state.freezeProtect) speed2On()
    restoreHeater()
}

def winterHighSpeed() {
    if (!isWinter()) { logDebug "winterHighSpeed: summer — skipping"; return }
    logInfo "Winter 10:00 AM — Speed 3 window open"
    if (!state.freezeProtect) speed3On()
}

def winterLowSpeed() {
    if (!isWinter()) { logDebug "winterLowSpeed: summer — skipping"; return }
    logInfo "Winter 6:00 PM — Speed 3 window closed, Speed 2"
    if (!state.freezeProtect) speed2On()
}

def transitionToSummer() {
    logInfo "Season transition → Summer (April 1)"
    applyCurrentSchedule()
}

def transitionToWinter() {
    logInfo "Season transition → Winter (November 1)"
    applyCurrentSchedule()
}

// ─── Freeze protection ────────────────────────────────────────────────────────

def pollWeatherTemp() {
    def uri = "https://paradise-weather.paradise-surfsidesc.workers.dev/api/weather"
    try {
        httpGet(uri) { resp ->
            if (resp.status == 200 && resp.data?.ok) {
                def tempF = resp.data.temp_f as BigDecimal
                state.outsideAirTempF = tempF
                logDebug "Weather poll: outside air = ${tempF}°F"
                checkFreezeProtection()
            } else {
                logWarn "Weather poll: unexpected response status ${resp.status}"
            }
        }
    } catch (e) {
        logWarn "Weather poll failed: ${e}"
    }
}

def waterTempHandler(evt) {
    logDebug "Pool water temp event: ${evt.value}°F"
    checkFreezeProtection()
}

def checkFreezeProtection() {
    def airTemp   = state.outsideAirTempF != null ? (state.outsideAirTempF as BigDecimal) : null
    def waterTemp = poolTempIn            ? (poolTempIn.currentTemperature as BigDecimal)  : null
    def airLimit  = (settings.freezeAirThreshold   ?: 35) as BigDecimal
    def waterLimit = (settings.freezeWaterThreshold ?: 38) as BigDecimal

    boolean triggered = (airTemp   != null && airTemp   <= airLimit)  ||
                        (waterTemp  != null && waterTemp  <= waterLimit)

    if (triggered && !state.freezeProtect) {
        state.freezeProtect = true
        logWarn "FREEZE PROTECTION ON — air: ${airTemp != null ? airTemp + '°F' : 'no data'}, water: ${waterTemp != null ? waterTemp + '°F' : 'no data'} → forcing Speed 3"
        speed3On()
    } else if (!triggered && state.freezeProtect) {
        state.freezeProtect = false
        logInfo "Freeze protection cleared — resuming schedule"
        applyCurrentSchedule()
    }
}

// ─── Core schedule applier ────────────────────────────────────────────────────

def applyCurrentSchedule() {
    def now  = new Date()
    def hhmm = now.hours * 60 + now.minutes

    logInfo "Applying schedule — season: ${isSummer() ? 'Summer' : 'Winter'}, time: ${String.format('%02d:%02d', now.hours, now.minutes)}, freeze: ${state.freezeProtect}"

    if (state.freezeProtect) {
        logDebug "applyCurrentSchedule: freeze protection active → Speed 3"
        speed3On()
        return
    }

    if (isSummer()) {
        if (hhmm < (15 * 60)) {
            logDebug "applyCurrentSchedule: Summer pre-peak → Speed 3"
            speed3On()
        } else if (hhmm < (18 * 60 + 15)) {
            logDebug "applyCurrentSchedule: Summer peak → Speed 2"
            speed2On()
        } else if (hhmm < (23 * 60)) {
            logDebug "applyCurrentSchedule: Summer post-peak → Speed 3"
            speed3On()
        } else {
            logDebug "applyCurrentSchedule: Summer night → Speed 2"
            speed2On()
        }
    } else {
        // Winter: Speed 3 only during 10:00 AM – 6:00 PM; Speed 2 all other hours
        if (hhmm >= (10 * 60) && hhmm < (18 * 60)) {
            logDebug "applyCurrentSchedule: Winter daytime → Speed 3"
            speed3On()
        } else {
            logDebug "applyCurrentSchedule: Winter off-hours → Speed 2"
            speed2On()
        }
        // TODO: Add ORP/pH/flow meter override check here in Phase 2
    }
}

// ─── Relay control helpers ────────────────────────────────────────────────────

def speed2On() {
    logDebug "→ Speed 2 ON (Relay 1 on, Relay 2 off)"
    relay1.on()
    relay2.off()
}

def speed3On() {
    logDebug "→ Speed 3 ON (Relay 2 on, Relay 1 off)"
    relay2.on()
    relay1.off()
}

def pumpOff() {
    logDebug "→ Pump OFF (both relays off)"
    relay1.off()
    relay2.off()
}

// ─── Heater helpers ───────────────────────────────────────────────────────────

def saveHeaterState() {
    state.heaterWasOn = (heater.currentSwitch == "on")
    logDebug "Heater state saved: heaterWasOn = ${state.heaterWasOn}"
}

def heaterOff() {
    logDebug "→ Heater OFF (peak hour)"
    heater.off()
}

def restoreHeater() {
    if (state.heaterWasOn) {
        logInfo "→ Heater restored ON"
        heater.on()
        state.heaterWasOn = false
    } else {
        logDebug "Heater not restored — was not on when peak started"
    }
}

// ─── Logging helpers ──────────────────────────────────────────────────────────

def logDebug(msg) { if (enableLogging) log.debug "[PumpScheduler] ${msg}" }
def logInfo(msg)  { log.info  "[PumpScheduler] ${msg}" }
def logWarn(msg)  { log.warn  "[PumpScheduler] ${msg}" }

// ─── Thermostat — 76°F at 11am June–August ────────────────────────────────────
// Add to mainPage() when ready:
//   input "ecobeeUpstairs", "capability.thermostat", title: "Ecobee Upstairs (device 2)", required: false
//   input "ecobeeMain",     "capability.thermostat", title: "Ecobee Main Floor (device 3)", required: false
// Add to initialize(): schedule("0 0 11 * * ?", "thermostatSetpoint")

def thermostatSetpoint() {
    def month = new Date().month + 1
    if (month < 6 || month > 8) { logDebug "thermostatSetpoint: not rental season — skipping"; return }
    logInfo "11 AM rental season — setting both thermostats to 76°F cooling setpoint"
    [ecobeeUpstairs, ecobeeMain].each { t ->
        if (t) {
            try { t.setCoolingSetpoint(76); logInfo "Set 76°F on ${t.displayName}" }
            catch (e) { logWarn "Failed to set thermostat ${t?.displayName}: ${e}" }
        }
    }
}
