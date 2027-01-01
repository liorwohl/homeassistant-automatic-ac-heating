import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import WebSocket from 'ws';

// Web server setup and static UI files
const app = express();
app.use(express.json());
app.use(express.static(import.meta.dirname));

// File paths & auth
const DATA_FILE = '/data/config.json';            // Where your saved UI config & schedule are stored
const AWAY_STATE_FILE = '/data/away-state.json';  // Remembers your "away" choice across restarts
const LOG_DIR = '/data/logs';                     // Folder for daily log files (kept for 7 days)
const token = process.env.SUPERVISOR_TOKEN;       // Home Assistant add-on API token (empty in local dev)

// Time units
const MINUTE_MS = 60000;                          // 1 minute in milliseconds
const HOUR_MS = 3600000;                          // 1 hour in milliseconds
const ALL_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

// Timing & debounce limits
const MAX_SENSOR_AGE_HOURS = 2;                   // Mark room temp sensor as offline if no update for this many hours
const MAX_OUTDOOR_AGE_HOURS = 8;                  // Mark outdoor temp sensor as offline if no update for this many hours (avoids flat-night false alarms)
const RATE_LIMIT_MINUTES = 5;                     // Wait at least this long between 0.5°C setpoint tweaks in cruise mode
const COAST_WAKEUP_HOLD_MINUTES = 10;             // Hold seeded intake & block downward steps while compressor warms up after coast
const COAST_WAKEUP_MAX_GAP = 7;                   // Cap coast-wake internal seed at room + this delta (prevents over-seeding warm/stale acTemp)
const STUCK_SENSOR_MINUTES = 20;                  // Wait this long before flagging/ignoring a frozen AC sensor (acTemp, indoorCoil, Hz, kWh)
const HEALTH_ALERT_REPEAT_MINUTES = 20;           // Repeat active HIGH/MEDIUM health notifications every X minutes until recovered
const HEALTH_LOW_REPEAT_MINUTES = 60;             // Repeat active LOW health notifications (outdoor temp, kWh) less frequently
const HEARTBEAT_MINUTES = 15;                     // How often to print a full status summary to the logs
const OFFLINE_DEBOUNCE_MINUTES = 5;               // Wait this long before alerting that an AC is offline
const WINDOW_DEBOUNCE_MINUTES = 3;                // Window must stay open this long before turning off ACs
const AWAY_PROMPT_TAG = 'ac_away_prompt';         // Notification ID so the prompt can be replaced/cleared cleanly
const BACKUP_PROMPT_TAG = 'ac_backup_prompt';     // Notification ID for backup heater ON/OFF prompts
const BACKUP_ON_DELTA = 1.8;                      // Room °C below target to consider ACs unable to keep up (e.g. 18°C -> 16.2°C)
const BACKUP_OFF_DELTA = 0.2;                     // Room °C below target to consider rooms recovered (e.g. 18°C -> 17.8°C)
const BACKUP_COLD_MINUTES = 20;                   // Minutes a room must stay <= target - 1.8°C before asking to turn on backup heater
const BACKUP_REASK_MINUTES = 60;                  // Re-ask ignored ON / away-OFF prompt after 60m (warm-OFF uses 30m)
const BACKUP_REASK_STEP = 0.5;                    // Re-ask early if room gets 0.5°C colder (ON) or climbs 0.5°C / 1.0°C warmer (OFF)
const CMD_DEDUP_MS = 10000;                       // Ignore identical service calls within this window (prevents double-fires)

// Temperature control thresholds (°C)
const DEFAULT_MIN_TEMP = 17;                      // Fallback minimum AC setpoint (°C) when HA entity doesn't report min_temp
const DEFAULT_MAX_TEMP = 30;                      // Fallback maximum AC setpoint (°C) when HA entity doesn't report max_temp
const SAFE_MIN_TEMP_FLOOR = 17;                   // Clamp HA min_temp to at least 17°C (avoids 7-16°C floors some ACs reject or treat as frost-protect)
const SAFE_MAX_TEMP_CEILING = 30;                 // Clamp HA max_temp to at most 30°C (avoids HA's 35°C generic default)
const FAST_WARMUP_DELTA = 1.0;                    // Blast max_temp (30°C) when room is >= this much below target
const FAST_WARMUP_HYSTERESIS = 0.2;               // Exit fast-warmup only once room is within (1.0 - 0.2 = 0.8°C) of target
const COAST_DELTA = 0.3;                          // Drop to min_temp (17°C) once room is >= this much above target (when outdoor temp is not rising)
const COAST_HYSTERESIS = 0.2;                     // Exit coast only once room drops this much below target (prevents short-cycling)
const OUTDOOR_TREND_DELTA = 0.5;                  // Outdoor temp change (°C) required to flip trend up/down (ignores jitter)
const CRUISE_DEADBAND_RATIO = 0.7;                // Require desired setpoint to move >= 0.7 * step (0.35°C) before stepping in cruise
const CRUISE_MAX_STEPUP_HZ = 55;                  // Block upward cruise setpoint steps when compressor is already >= this Hz (protects COP)
const OUTDOOR_COIL_FROST_HOLD_TEMP = 1;           // Block upward cruise steps when outdoor coil temp is below this temp (°C)
const COLD_SNAP_RAMP_START_ERROR = 1.2;           // Room gap (°C) below target where frost hold releases and Hz/coil ceilings start sliding up
const COLD_SNAP_HZ_PER_DEGREE = 20;               // Extra compressor Hz ceiling allowed per °C past COLD_SNAP_RAMP_START_ERROR (1.5°C -> 61, 2.0°C -> 71, 2.5°C -> 81 Hz)
const COLD_SNAP_COIL_DEG_PER_DEGREE = 4;          // Extra indoor-coil overheat ceiling (°C) allowed per °C past COLD_SNAP_RAMP_START_ERROR (capped at COIL_OVERHEAT_MAX)

// Auto fan speed defaults (can be overridden per AC in UI; ignored if entity has no hz or indoor coil sensor)
const FAN_HYSTERESIS = 0.2;                       // Buffer (°C) before stepping auto fan down on room-temp demand
const FAN_HOLD_MINUTES = 5;                       // Minimum time to hold a fan speed before changing again (prevents hunting)
const FAN_STARTUP_SURGE_MINUTES = 2;              // Ignore high-Hz fan jump briefly after waking from 0 Hz (prevents startup fan spikes)
const DEFAULT_FAN_HIGH_HZ = 37;                   // Default compressor frequency to switch auto fan to HIGH
const FAN_MED_HZ = 15;                            // Switch auto fan to MEDIUM when compressor frequency reaches this Hz
const FAN_MED_HZ_RELEASE = 10;                    // Keep MEDIUM fan until compressor drops below this Hz
const DEFAULT_CEILING_POOL_DELTA = 8;             // Default ceiling intake vs room delta (°C) to force HIGH fan
const COIL_OVERHEAT_OFFSET = 28;                  // Auto coil overheat threshold: targetTemp + 28°C (e.g. 18°C -> 46°C, 21°C -> 49°C)
const COIL_OVERHEAT_MIN = 42;                     // Lower bound (°C) for auto coil overheat guard
const COIL_OVERHEAT_MAX = 52;                     // Upper bound (°C) for auto coil overheat guard (below hardware high-pressure derating)
const COIL_STEPDOWN_DELTA = 2;                    // Step setpoint down by 0.5°C every 5m during coil-hold if indoor coil stays >= overheatTemp + this delta
const COIL_HIGH_HZ_STEPDOWN_MINUTES = 15;         // Step setpoint down by 0.5°C during coil-hold if hz >= 55 and indoor coil >= overheatTemp for this long (while within 1.2°C of target)
const COIL_OVERHEAT_RELEASE_DELTA = 8;            // Hysteresis (°C) below coil overheat threshold before releasing HIGH fan
const FAN_RANKS = { low: 0, medium: 1, high: 2 }; // Numeric order used to clamp auto fan to a block's Max Auto Fan
const MAX_FAN_OVERRIDE_ERROR = 2.5;               // Lift a block's max_fan cap (e.g. medium -> high) in heat mode if room drops >= this much (°C) below target

// Defrost detection (°C)
const DEFROST_DROP_DELTA = 4;                     // Freeze setpoint/fan if AC intake temp (acTemp) suddenly drops by this much
const INDOOR_COIL_DEFROST_DROP_DELTA = 8;         // Freeze setpoint/fan immediately if indoor coil temp drops by this much
const INDOOR_COIL_DEFROST_OFFSET = 14;            // Auto indoor-coil defrost ceiling: targetTemp + 14°C (e.g. 18°C -> 32°C, 21°C -> 35°C)
const INDOOR_COIL_DEFROST_MIN = 28;               // Lower bound (°C) for indoor-coil drop-based defrost hold
const INDOOR_COIL_DEFROST_MAX = 36;               // Upper bound (°C) for indoor-coil drop-based defrost hold (avoids fan-up false traps)

// Notification styling by severity (separate Android channels so HIGH/MEDIUM/LOW keep their own priority)
const HEALTH_SEVERITY = {
  HIGH: { emoji: '🔴', importance: 'high', color: '#ff3b30', channel: 'ac_health_high', repeat: HEALTH_ALERT_REPEAT_MINUTES },
  MEDIUM: { emoji: '🟠', importance: 'default', color: '#ff9800', channel: 'ac_health_medium', repeat: HEALTH_ALERT_REPEAT_MINUTES },
  LOW: { emoji: '🟡', importance: 'low', color: '#ffc107', channel: 'ac_health_low', repeat: HEALTH_LOW_REPEAT_MINUTES }
};

// Shared state used by the automation and unit tests
export const state = {
  config: { acs: [], windows: [], master: '', guest: '', zone: 'zone.home', outdoor_temp: '', backup_heater: '', schedule: [] },
  states: {},
  roomState: {},
  energyState: {},
  copStats: {},               // Hourly rolling COP/cycle telemetry per AC
  outdoorTrend: null,
  lastScheduleKeys: {},
  pendingFanTimers: {},
  pendingSwingTimers: {},
  lastCmds: {},
  presetNotified: new Set(),  // Tracks ACs already notified for an active rogue preset glitch
  healthAlerts: {},           // Unified data-health tracker (checks 1-7): { [key]: { val, since, lastNotifiedAt, tag, entityId } }
  windowOpenSince: {},
  awayDecision: null, // null (unanswered), 'off', or 'keep'
  lastAwayPromptAt: 0,
  backupState: { coldSince: 0, promptType: null, promptAt: 0, promptTemp: null, declined: false }
};

// WebSocket, timer, and entity-tracking variables
let msgId = 1;
let getConfigId = null;
let getStatesId = null;
let haTimeZone = 'UTC';
let evaluateTimeout = null;
let periodicTimer = null;
let ws = null;
let reconnectTimer = null;
let lastHeartbeatAt = 0;
let wsRetryCount = 0;
let relevantEntities = new Set();

// Rebuild the set of entity IDs that should trigger a re-check when they change
function rebuildRelevantEntities() {
  relevantEntities = new Set([
    state.config.master,
    state.config.guest,
    state.config.zone,
    state.config.backup_heater,
    ...state.config.acs.map(ac => ac.entity_id),
    ...state.config.acs.map(ac => ac.temp_sensor),
    ...state.config.windows
  ].filter(Boolean));
}

// Derive base sensor prefix (e.g. sensor.152832117696006) from a climate entity ID
function getBaseSensorId(acEntityId) {
  return acEntityId.replace(/^climate\./, 'sensor.').replace(/_climate$/, '');
}

// Derive base switch prefix (e.g. switch.152832117696006) from a climate entity ID
function getBaseSwitchId(acEntityId) {
  return acEntityId.replace(/^climate\./, 'switch.').replace(/_climate$/, '');
}

// Clamp an auto fan speed to the configured max_fan ceiling
function clampFan(fan, maxFan = 'high') {
  const maxRank = FAN_RANKS[maxFan] ?? FAN_RANKS.high;
  const fanRank = FAN_RANKS[fan] ?? FAN_RANKS.low;
  return fanRank > maxRank ? maxFan : fan;
}

// Read AC min/max setpoint limits from Home Assistant attributes, clamped to safe AC bounds
function getAcTempBounds(attributes) {
  const rawMin = Number.parseFloat(attributes?.min_temp);
  const rawMax = Number.parseFloat(attributes?.max_temp);
  const minTemp = Number.isNaN(rawMin) ? DEFAULT_MIN_TEMP : Math.min(SAFE_MAX_TEMP_CEILING, Math.max(SAFE_MIN_TEMP_FLOOR, rawMin));
  const maxTemp = Number.isNaN(rawMax) ? DEFAULT_MAX_TEMP : Math.max(minTemp, Math.min(SAFE_MAX_TEMP_CEILING, rawMax));
  return { minTemp, maxTemp };
}

// Derive coil overheat threshold relative to target temp (adapts automatically to any target)
function getCoilOverheatTemp(targetTemp) {
  return Math.min(COIL_OVERHEAT_MAX, Math.max(COIL_OVERHEAT_MIN, targetTemp + COIL_OVERHEAT_OFFSET));
}

// Derive indoor-coil defrost ceiling relative to target temp (adapts automatically to any target)
function getIndoorCoilDefrostMaxTemp(targetTemp) {
  return Math.min(INDOOR_COIL_DEFROST_MAX, Math.max(INDOOR_COIL_DEFROST_MIN, targetTemp + INDOOR_COIL_DEFROST_OFFSET));
}

// Resolve the swing_mode to enforce for a climate entity (null if AC does not report swing_mode)
function getTargetSwingMode(acState, wantSwing) {
  const currentSwing = acState?.attributes?.swing_mode;
  if (!currentSwing) {
    return null;
  }
  if (!wantSwing) {
    return 'off';
  }
  const modes = acState.attributes?.swing_modes;
  if (!Array.isArray(modes) || modes.includes('vertical')) {
    return 'vertical';
  }
  return modes.find(m => m !== 'off') || 'vertical';
}

// Current date string (YYYY-MM-DD) in Home Assistant's timezone
function getTodayStr() {
  return new Date().toLocaleDateString('en-CA', { timeZone: haTimeZone });
}

// Current 24-hour time string (HH:MM) in Home Assistant's timezone
function getLocalTimeStr() {
  return new Date().toLocaleTimeString('en-GB', {
    timeZone: haTimeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });
}

// Current short weekday string (Mon..Sun) in Home Assistant's timezone
function getLocalDayStr() {
  return new Date().toLocaleDateString('en-US', { timeZone: haTimeZone, weekday: 'short' });
}

// Delete log files older than 7 days
function pruneOldLogs() {
  if (!fs.existsSync(LOG_DIR)) {
    return;
  }
  const cutoff = Date.now() - 7 * 24 * HOUR_MS;
  for (const f of fs.readdirSync(LOG_DIR)) {
    const t = Date.parse(`${f.replace(/\.log$/, '')}T00:00:00Z`);
    if (!Number.isNaN(t) && t < cutoff) {
      fs.unlinkSync(path.join(LOG_DIR, f));
    }
  }
}

// Format a log entry with local 24-hour timestamp
function formatLogLine(...args) {
  const timestamp = new Date().toLocaleString('en-GB', {
    timeZone: haTimeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  return `[${timestamp}] ${args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
}

// Print to console and append to today's log file when running inside Home Assistant
function log(...args) {
  const line = formatLogLine(...args);
  console.log(line);
  if (!token) {
    return;
  }
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const logPath = path.join(LOG_DIR, `${getTodayStr()}.log`);
    const isNewFile = !fs.existsSync(logPath);
    if (isNewFile && !String(args[0]).startsWith('[CONFIG]')) {
      const header = formatLogLine('[CONFIG] Daily snapshot:', JSON.stringify(state.config));
      fs.appendFileSync(logPath, `${header}\n`);
    }
    fs.appendFileSync(logPath, `${line}\n`);
  } catch (err) {
    console.error('[LOG WRITE ERROR]', err.message);
  }
}

// Persist away decision to disk so restarts while away don't reset it
export function saveAwayState(filePath = AWAY_STATE_FILE) {
  if (!token && filePath === AWAY_STATE_FILE) {
    return;
  }
  try {
    fs.writeFileSync(filePath, JSON.stringify({
      awayDecision: state.awayDecision,
      lastAwayPromptAt: state.lastAwayPromptAt
    }));
  } catch (err) {
    log('[AWAY STATE WRITE ERROR]', err.message);
  }
}

// Restore persisted away decision on startup
export function loadAwayState(filePath = AWAY_STATE_FILE) {
  if (!fs.existsSync(filePath)) {
    return;
  }
  try {
    const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    state.awayDecision = saved.awayDecision ?? null;
    state.lastAwayPromptAt = saved.lastAwayPromptAt ?? 0;
    log(`[AWAY] Restored persisted state: decision=${state.awayDecision}, lastPrompt=${state.lastAwayPromptAt}`);
  } catch (err) {
    log('[AWAY STATE READ ERROR]', err.message);
  }
}

// Load saved config and persisted away state from disk on startup
if (fs.existsSync(DATA_FILE)) {
  state.config = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  log('[CONFIG] Loaded:', JSON.stringify(state.config, null, 2));
} else {
  log('[CONFIG] No config file found, using defaults:', JSON.stringify(state.config, null, 2));
}
loadAwayState();
rebuildRelevantEntities();

// Return a short diff string when a watched entity changes, or null for noisy attribute updates
export function describeStateChange(entityId, oldState, newState) {
  if (entityId.startsWith('climate.')) {
    const diffs = [];
    if (oldState?.state !== newState?.state) {
      diffs.push(`mode ${oldState?.state ?? 'none'}->${newState?.state ?? 'none'}`);
    }
    const oldTemp = oldState?.attributes?.temperature;
    const newTemp = newState?.attributes?.temperature;
    if (oldTemp !== newTemp) {
      diffs.push(`temp ${oldTemp ?? 'none'}->${newTemp ?? 'none'}`);
    }
    const oldFan = oldState?.attributes?.fan_mode;
    const newFan = newState?.attributes?.fan_mode;
    if (oldFan !== newFan) {
      diffs.push(`fan ${oldFan ?? 'none'}->${newFan ?? 'none'}`);
    }
    const oldPreset = oldState?.attributes?.preset_mode ?? 'none';
    const newPreset = newState?.attributes?.preset_mode ?? 'none';
    if (oldPreset !== newPreset) {
      diffs.push(`preset ${oldPreset}->${newPreset}`);
    }
    const oldSwing = oldState?.attributes?.swing_mode ?? 'none';
    const newSwing = newState?.attributes?.swing_mode ?? 'none';
    if (oldSwing !== newSwing) {
      diffs.push(`swing ${oldSwing}->${newSwing}`);
    }
    const oldAction = oldState?.attributes?.hvac_action ?? 'none';
    const newAction = newState?.attributes?.hvac_action ?? 'none';
    if (oldAction !== newAction) {
      diffs.push(`action ${oldAction}->${newAction}`);
    }
    return diffs.length ? diffs.join(', ') : null;
  }

  if (oldState?.state === newState?.state) {
    return null;
  }
  return `${oldState?.state ?? 'none'}->${newState?.state ?? 'none'}`;
}

// Format live telemetry context for climate hvac_action change events
function formatClimateContext(entityId, s) {
  const ac = state.config.acs.find(a => a.entity_id === entityId);
  const base = getBaseSensorId(entityId);
  const hz = state.states[`${base}_compressor_frequency`]?.state;
  const indoorCoilTemp = state.states[`${base}_indoor_coil_temperature`]?.state;
  const parts = [
    s?.attributes?.temperature !== undefined ? `sp=${s.attributes.temperature}°C` : '',
    s?.attributes?.current_temperature !== undefined ? `acTemp=${s.attributes.current_temperature}°C` : '',
    ac?.temp_sensor && state.states[ac.temp_sensor] ? `room=${state.states[ac.temp_sensor].state}°C` : '',
    hz !== undefined ? `hz=${hz}` : '',
    indoorCoilTemp !== undefined ? `indoorCoil=${indoorCoilTemp}°C` : '',
    state.roomState[entityId]?.modeTag ? `mode=${state.roomState[entityId].modeTag}` : ''
  ].filter(Boolean);
  return parts.length ? ` (${parts.join(' ')})` : '';
}

// Check if an identical service call was already sent within CMD_DEDUP_MS
function isDuplicateCmd(domain, service, entityIds, data = {}) {
  const dedupKey = `${domain}.${service}:${(entityIds || []).join(',')}`;
  const prevCmd = state.lastCmds[dedupKey];
  return Boolean(prevCmd && prevCmd.val === JSON.stringify(data) && (Date.now() - prevCmd.ts) < CMD_DEDUP_MS);
}

// Send a service call to Home Assistant over WebSocket (deduplicated within CMD_DEDUP_MS)
function callService(ws, domain, service, entityIds, data = {}) {
  if (isDuplicateCmd(domain, service, entityIds, data)) {
    return;
  }
  const dedupKey = `${domain}.${service}:${(entityIds || []).join(',')}`;
  state.lastCmds[dedupKey] = { val: JSON.stringify(data), ts: Date.now() };

  if (!ws || ws.readyState !== WebSocket.OPEN) {
    log(`[ERROR] Cannot send ${domain}.${service} - WebSocket is disconnected!`);
    return;
  }
  const payload = {
    id: msgId++,
    type: 'call_service',
    domain,
    service,
    service_data: data,
    ...(entityIds?.length ? { target: { entity_id: entityIds } } : {})
  };
  log(`[ACTION] Calling ${domain}.${service} on ${entityIds ? entityIds.join(', ') : 'all'} ${Object.keys(data).length ? JSON.stringify(data) : ''}`);
  ws.send(JSON.stringify(payload));
}

// Mute the AC beep (prompt_tone) before sending commands
function ensureSilent(ws, acEntityIds) {
  const switchesToMute = acEntityIds
    .map(id => `${getBaseSwitchId(id)}_prompt_tone`)
    .filter(switchId => state.states[switchId] && state.states[switchId].state !== 'off');

  if (switchesToMute.length > 0) {
    callService(ws, 'switch', 'turn_off', switchesToMute);
  }
}

// Send a persistent actionable notification once when the house empties asking whether to turn off the ACs
function sendAwayPrompt(ws, timeStr) {
  log(`[AWAY] House empty — asking whether to turn off ACs (${timeStr})`);
  callService(ws, 'notify', 'notify', null, {
    title: `🏠 Left the house — AC is still ON (${timeStr})`,
    message: 'Out for 24+ hours? Tap a button (defaults to keeping AC ON).',
    data: {
      tag: AWAY_PROMPT_TAG,
      channel: 'ac_away',
      importance: 'default',
      persistent: true,
      sticky: true,
      color: '#ff9800',
      notification_icon: 'mdi:home-thermometer-outline',
      actions: [
        { action: 'AC_AWAY_OFF', title: 'Yes, turn OFF' },
        { action: 'AC_AWAY_KEEP', title: 'No, keep ON' }
      ]
    }
  });
}

// Dismiss the away prompt on all devices once answered or when someone returns home
function clearAwayPrompt(ws) {
  callService(ws, 'notify', 'notify', null, {
    message: 'clear_notification',
    data: { tag: AWAY_PROMPT_TAG }
  });
}

// Return true if the configured backup heater entity is currently on
function isBackupHeaterOn(entityState) {
  return Boolean(entityState && !['off', 'unavailable', 'unknown'].includes(entityState.state));
}

// Format configured backup heater status and active cold timer for heartbeat logs
function getBackupHeaterInfo(now) {
  const entityId = state.config.backup_heater;
  if (!entityId) {
    return '';
  }
  const st = state.states[entityId]?.state || 'missing';
  const coldMins = state.backupState.coldSince ? Math.round((now - state.backupState.coldSince) / MINUTE_MS) : 0;
  const suffix = coldMins > 0 ? `(cold ${coldMins}m)` : (state.backupState.promptType ? `(prompt=${state.backupState.promptType}${state.backupState.declined ? ':no' : ''})` : '');
  return ` backup=${st}${suffix}`;
}

// Turn the configured backup heater on or off (supports climate.* thermostats/ACs and switch.* smart plugs)
function setBackupHeater(ws, turnOn) {
  const entityId = state.config.backup_heater;
  if (!entityId) {
    return;
  }
  const domain = entityId.split('.')[0];
  if (!turnOn) {
    callService(ws, domain, 'turn_off', [entityId]);
    return;
  }
  if (domain === 'climate') {
    const timeStr = getLocalTimeStr();
    const heatTargets = state.config.acs
      .map(ac => getTargetBlock(ac.entity_id, timeStr))
      .filter(b => b?.mode === 'heat')
      .map(b => Number.parseFloat(b.temp))
      .filter(t => !Number.isNaN(t));
    const desiredTemp = (heatTargets.length ? Math.max(...heatTargets) : 18) + 1;
    const attrs = state.states[entityId]?.attributes;
    const curTemp = Number.parseFloat(attrs?.temperature);
    if (Number.isNaN(curTemp) || curTemp < desiredTemp) {
      const { minTemp, maxTemp } = getAcTempBounds(attrs);
      const targetTemp = Math.min(maxTemp, Math.max(minTemp, desiredTemp));
      callService(ws, 'climate', 'set_temperature', [entityId], { temperature: targetTemp, hvac_mode: 'heat' });
    } else {
      callService(ws, 'climate', 'set_hvac_mode', [entityId], { hvac_mode: 'heat' });
    }
    return;
  }
  callService(ws, domain, 'turn_on', [entityId]);
}

// Dismiss backup heater prompt and reset prompt tracking
function clearBackupPrompt(ws, resetCold = false) {
  const bs = state.backupState;
  if (bs.promptType) {
    log(`[BACKUP] Cleared prompt (${bs.promptType})`);
    if (!bs.declined) {
      callService(ws, 'notify', 'notify', null, {
        message: 'clear_notification',
        data: { tag: BACKUP_PROMPT_TAG }
      });
    }
  }
  if (resetCold && bs.coldSince) {
    log('[BACKUP] Cold timer cleared');
    bs.coldSince = 0;
  }
  bs.promptType = null;
  bs.promptAt = 0;
  bs.promptTemp = null;
  bs.declined = false;
}

// Send an actionable Yes/No notification for the backup heater
function sendBackupPrompt(ws, title, message, yesAction, yesTitle, noAction, noTitle) {
  log(`[BACKUP] ${title}: ${message}`);
  callService(ws, 'notify', 'notify', null, {
    title,
    message,
    data: {
      tag: BACKUP_PROMPT_TAG,
      channel: 'ac_backup',
      importance: 'default',
      persistent: true,
      sticky: true,
      color: '#ff9800',
      notification_icon: 'mdi:radiator',
      actions: [
        { action: yesAction, title: yesTitle },
        { action: noAction, title: noTitle }
      ]
    }
  });
}

// Handle button taps from Companion App notifications (away, backup heater, and health alert actions)
export function handleNotificationAction(ws, action) {
  if (action === 'AC_AWAY_OFF') {
    log('[AWAY] User chose AC_AWAY_OFF -> turning off ACs');
    state.awayDecision = 'off';
    state.lastAwayPromptAt = 0;
    saveAwayState();
    clearAwayPrompt(ws);
    evaluateLogic(ws);
  } else if (action === 'AC_AWAY_KEEP') {
    log('[AWAY] User chose AC_AWAY_KEEP -> keeping ACs on while away');
    state.awayDecision = 'keep';
    state.lastAwayPromptAt = 0;
    saveAwayState();
    clearAwayPrompt(ws);
  } else if (action === 'AC_BACKUP_ON') {
    log('[BACKUP] User chose AC_BACKUP_ON -> turning on backup heater');
    callService(ws, 'notify', 'notify', null, { message: 'clear_notification', data: { tag: BACKUP_PROMPT_TAG } });
    state.backupState.coldSince = 0;
    state.backupState.declined = true;
    state.backupState.promptAt = Date.now();
    setBackupHeater(ws, true);
  } else if (action === 'AC_BACKUP_OFF') {
    log('[BACKUP] User chose AC_BACKUP_OFF -> turning off backup heater');
    callService(ws, 'notify', 'notify', null, { message: 'clear_notification', data: { tag: BACKUP_PROMPT_TAG } });
    state.backupState.declined = true;
    state.backupState.promptAt = Date.now();
    setBackupHeater(ws, false);
  } else if (action === 'AC_BACKUP_NO_ON' || action === 'AC_BACKUP_NO_OFF') {
    log(`[BACKUP] User chose ${action}`);
    callService(ws, 'notify', 'notify', null, { message: 'clear_notification', data: { tag: BACKUP_PROMPT_TAG } });
    state.backupState.declined = true;
    state.backupState.promptAt = Date.now();
  } else if (action?.startsWith('AC_HEALTH_RELOAD:')) {
    const entityId = action.slice('AC_HEALTH_RELOAD:'.length);
    log(`[HEALTH] Reloading integration for ${entityId}`);
    callService(ws, 'homeassistant', 'reload_config_entry', [entityId]);
    dismissHealthAlertsFor(ws, entityId);
  } else if (action?.startsWith('AC_HEALTH_RESTART:')) {
    const entityId = action.slice('AC_HEALTH_RESTART:'.length);
    log(`[HEALTH] Turning off ${entityId} for restart`);
    delete state.roomState[entityId];
    ensureSilent(ws, [entityId]);
    callService(ws, 'climate', 'turn_off', [entityId]);
    dismissHealthAlertsFor(ws, entityId);
  }
}

// Read numeric outdoor temperature from configured entity (weather.* or sensor.*)
function getOutdoorTemp() {
  const entityId = state.config.outdoor_temp;
  if (!entityId) {
    return NaN;
  }
  const entity = state.states[entityId];
  const raw = entityId.startsWith('weather.') ? entity?.attributes?.temperature : entity?.state;
  return Number.parseFloat(raw);
}

// Track outdoor temperature trend ('up' | 'down' | 'flat') using a value deadband (no hardcoded time window)
export function updateOutdoorTrend() {
  const val = getOutdoorTemp();
  if (Number.isNaN(val)) {
    return state.outdoorTrend?.dir || 'flat';
  }
  const prev = state.outdoorTrend;
  if (!prev) {
    state.outdoorTrend = { anchor: val, dir: 'flat' };
    return 'flat';
  }
  const delta = Number((val - prev.anchor).toFixed(4));
  if (delta >= OUTDOOR_TREND_DELTA) {
    state.outdoorTrend = { anchor: val, dir: 'up' };
  } else if (delta <= -OUTDOOR_TREND_DELTA) {
    state.outdoorTrend = { anchor: val, dir: 'down' };
  } else if ((prev.dir === 'up' && val > prev.anchor) || (prev.dir === 'down' && val < prev.anchor)) {
    prev.anchor = val;
  }
  return state.outdoorTrend.dir;
}

// Format configured outdoor temperature and trend arrow for heartbeat logs
function getOutdoorTempInfo() {
  const val = getOutdoorTemp();
  if (Number.isNaN(val)) {
    return '';
  }
  const dir = updateOutdoorTrend();
  const arrow = dir === 'up' ? '↑' : (dir === 'down' ? '↓' : '');
  return ` outside=${val}°C${arrow}`;
}

// Read direct power sensor if active (>0W seen), otherwise estimate Watts from cumulative kWh
export function getEnergyInfo(acEntityId, now) {
  const base = getBaseSensorId(acEntityId);
  const energyId = `${base}_total_energy_consumption`;
  const rawKwh = Number.parseFloat(state.states[energyId]?.state);

  const directRaw = state.states[`${base}_real_time_power`]?.state ?? state.states[`${base}_power`]?.state;
  const directW = Number.parseFloat(directRaw);

  const prevE = state.energyState[acEntityId];
  const hasDirectPower = Boolean(prevE?.hasDirectPower || (!Number.isNaN(directW) && directW > 0));

  if (hasDirectPower && !Number.isNaN(directW)) {
    state.energyState[acEntityId] = { kwh: rawKwh, ts: now, avgW: Math.round(directW), hasDirectPower: true };
    const kwhPart = Number.isNaN(rawKwh) ? '' : ` kwh=${rawKwh}`;
    return `${kwhPart} (${Math.round(directW)}W)`;
  }

  if (Number.isNaN(rawKwh)) {
    return '';
  }

  const acState = state.states[acEntityId];
  const hz = Number.parseFloat(state.states[`${base}_compressor_frequency`]?.state);
  const isIdle = acState?.state === 'off' || acState?.attributes?.hvac_action === 'idle' || (!Number.isNaN(hz) && hz === 0);
  if (isIdle) {
    state.energyState[acEntityId] = { kwh: rawKwh, ts: now, avgW: null, hasDirectPower: false };
    return ` kwh=${rawKwh}`;
  }

  let avgW = prevE?.avgW ?? null;
  if (prevE) {
    const dtHours = (now - prevE.ts) / HOUR_MS;
    const dKwh = rawKwh - prevE.kwh;
    if (dKwh > 0 && dtHours >= 1 / 60) {
      avgW = Math.round((dKwh / dtHours) * 1000);
      state.energyState[acEntityId] = { kwh: rawKwh, ts: now, avgW, hasDirectPower: false };
    } else if (dKwh <= 0 && (now - prevE.ts) >= STUCK_SENSOR_MINUTES * MINUTE_MS) {
      avgW = null;
      prevE.avgW = null;
    }
  } else {
    state.energyState[acEntityId] = { kwh: rawKwh, ts: now, avgW: null, hasDirectPower: false };
  }
  return ` kwh=${rawKwh}${avgW !== null && avgW > 0 ? ` (~${avgW}W)` : ''}`;
}

// Accumulate time-weighted hourly COP/cycle stats per AC and log a [COP] summary every hour
export function recordCopTick(ac, s, rs, hz, indoorCoilTemp, now, targetTemp, outdoorCoilTemp = NaN) {
  const id = ac.entity_id;
  const rawKwh = Number.parseFloat(state.states[`${getBaseSensorId(id)}_total_energy_consumption`]?.state);
  const curAction = s.attributes?.hvac_action || (!Number.isNaN(hz) ? (hz > 0 ? 'heating' : 'idle') : 'unknown');
  const inDefrost = rs?.modeTag === 'defrost-hold' || curAction === 'defrosting';
  const fresh = () => ({
    startTs: now, lastTs: now, startKwh: rawKwh, lastAction: curAction,
    runMs: 0, idleMs: 0, defMs: 0, highHzMs: 0, frostHoldMs: 0, rampMs: 0, cycles: 0,
    hzSum: 0, hzMs: 0, hzMax: 0, indoorCoilSum: 0, indoorCoilMs: 0, indoorCoilMax: -Infinity,
    outdoorCoilSum: 0, outdoorCoilMs: 0, outdoorCoilMin: Infinity,
    gapSum: 0, gapMs: 0, roomSum: 0, roomMs: 0
  });

  const st = state.copStats[id];
  if (!st) {
    state.copStats[id] = fresh();
    return;
  }

  const dt = Math.max(0, Math.min(now - st.lastTs, 5 * MINUTE_MS));
  st.lastTs = now;
  if (Number.isNaN(st.startKwh) && !Number.isNaN(rawKwh)) {
    st.startKwh = rawKwh;
  }
  if (st.lastAction === 'heating' && curAction === 'idle' && rs && rs.modeTag !== 'coast' && !inDefrost) {
    st.cycles++;
  }
  st.lastAction = curAction;

  const rawRoom = rs?.rawRoom ?? Number.parseFloat(state.states[ac.temp_sensor]?.state);
  const rawInternal = rs?.rawInternal ?? Number.parseFloat(s.attributes?.current_temperature);
  if (!Number.isNaN(rawRoom)) {
    st.roomSum += rawRoom * dt;
    st.roomMs += dt;
  }
  if (inDefrost) {
    st.defMs += dt;
  } else if (curAction === 'heating' || (!Number.isNaN(hz) && hz > 0)) {
    st.runMs += dt;
    if (!Number.isNaN(hz)) {
      st.hzSum += hz * dt;
      st.hzMs += dt;
      st.hzMax = Math.max(st.hzMax, hz);
      if (hz >= CRUISE_MAX_STEPUP_HZ) { st.highHzMs += dt; }
    }
    if (!Number.isNaN(indoorCoilTemp)) {
      st.indoorCoilSum += indoorCoilTemp * dt;
      st.indoorCoilMs += dt;
      st.indoorCoilMax = Math.max(st.indoorCoilMax, indoorCoilTemp);
    }
    if (!Number.isNaN(outdoorCoilTemp)) {
      st.outdoorCoilSum += outdoorCoilTemp * dt;
      st.outdoorCoilMs += dt;
      st.outdoorCoilMin = Math.min(st.outdoorCoilMin, outdoorCoilTemp);
    }
    if (rs?.holdReason?.includes('frost')) { st.frostHoldMs += dt; }
    if (rs?.coldSnapActive) { st.rampMs += dt; }
    if (!Number.isNaN(rawRoom) && !Number.isNaN(rawInternal)) {
      st.gapSum += (rawInternal - rawRoom) * dt;
      st.gapMs += dt;
    }
  } else {
    st.idleMs += dt;
  }

  const elapsedMs = now - st.startTs;
  if (elapsedMs < HOUR_MS) {
    return;
  }

  const toM = ms => Math.round(ms / MINUTE_MS);
  const hiM = toM(st.highHzMs);
  const frostM = toM(st.frostHoldMs);
  const rampM = toM(st.rampMs);
  const metrics = [
    st.hzMs > 0 ? `hz=${Math.round(st.hzSum / st.hzMs)}/${st.hzMax}${hiM > 0 ? `(>=${CRUISE_MAX_STEPUP_HZ}:${hiM}m)` : ''}` : '',
    st.indoorCoilMs > 0 ? `indoorCoil=${(st.indoorCoilSum / st.indoorCoilMs).toFixed(1)}/${st.indoorCoilMax.toFixed(1)}°C` : '',
    st.outdoorCoilMs > 0 ? `outdoorCoil=${(st.outdoorCoilSum / st.outdoorCoilMs).toFixed(1)}/${st.outdoorCoilMin.toFixed(1)}°C` : '',
    st.gapMs > 0 ? `gap=${(st.gapSum / st.gapMs).toFixed(1)}°C` : '',
    st.roomMs > 0 ? `room=${(st.roomSum / st.roomMs).toFixed(2)}/${targetTemp}°C` : '',
    frostM > 0 ? `frostHold=${frostM}m` : '',
    rampM > 0 ? `ramp=${rampM}m` : ''
  ].filter(Boolean).join(' ');
  const dKwh = !Number.isNaN(rawKwh) && !Number.isNaN(st.startKwh) ? Math.max(0, rawKwh - st.startKwh) : NaN;
  const outVal = getOutdoorTemp();
  const energy = [
    !Number.isNaN(dKwh) ? `+${dKwh.toFixed(2)}kWh (${Math.round((dKwh / (elapsedMs / HOUR_MS)) * 1000)}W)` : '',
    !Number.isNaN(outVal) ? `out=${outVal}°C` : ''
  ].filter(Boolean).join(' ');
  const summary = [
    `${toM(elapsedMs)}m run=${toM(st.runMs)}m idle=${toM(st.idleMs)}m def=${toM(st.defMs)}m cycles=${st.cycles}`,
    metrics,
    energy
  ].filter(Boolean).join(' | ');
  log(`[COP] ${id}: ${summary}`);

  state.copStats[id] = fresh();
}

// Check if an external temp sensor (or weather.* entity) is missing, non-numeric, or older than maxAgeHours
export function getSensorError(sensorId, maxAgeHours = MAX_SENSOR_AGE_HOURS) {
  const sensor = state.states[sensorId];
  const rawVal = sensorId.startsWith('weather.') ? sensor?.attributes?.temperature : sensor?.state;
  const lastTimestamp = sensor?.last_reported || sensor?.last_updated;
  const ageInHours = lastTimestamp ? (Date.now() - Date.parse(lastTimestamp)) / HOUR_MS : Infinity;

  if (sensor && !Number.isNaN(Number.parseFloat(rawVal)) && ageInHours <= maxAgeHours) {
    return null;
  }
  if (!sensor || Number.isNaN(Number.parseFloat(rawVal))) {
    return rawVal ? `${rawVal[0].toUpperCase()}${rawVal.slice(1)}` : 'Missing';
  }
  return `Stale ${Number.isFinite(ageInHours) ? ageInHours.toFixed(1) : '?'}h (${rawVal}°C)`;
}

// Return true once a monitored AC sensor (indoor_coil or hz) has been flagged frozen for >= STUCK_SENSOR_MINUTES
function isSensorFrozen(type, entityId, now) {
  const entry = state.healthAlerts[`${type}:${entityId}`];
  return Boolean(entry && (now - entry.since) >= STUCK_SENSOR_MINUTES * MINUTE_MS);
}

// Calculate the AC setpoint from the room sensor (fast-warmup, coast, cruise, coil-hold, or defrost hold)
export function getEffectiveTemp(acConfig, targetTemp, targetMode, blockTime, useSensor = true) {
  if (!acConfig.temp_sensor) {
    return targetTemp;
  }

  const acState = state.states[acConfig.entity_id];
  const attributes = acState?.attributes;
  const { minTemp, maxTemp } = getAcTempBounds(attributes);
  const clampedTarget = Math.min(maxTemp, Math.max(minTemp, targetTemp));
  if (!useSensor) {
    return clampedTarget;
  }

  const prev = state.roomState[acConfig.entity_id];
  const sameTarget = Boolean(prev && prev.targetTemp === targetTemp && prev.targetMode === targetMode);
  const rawRoom = Number.parseFloat(state.states[acConfig.temp_sensor]?.state);
  let rawInternal = Number.parseFloat(attributes?.current_temperature);
  if (Number.isNaN(rawRoom) || Number.isNaN(rawInternal) || rawInternal < 5 || rawInternal > 40) {
    if (!Number.isNaN(rawRoom) && sameTarget) {
      const coastNeedsHeat = targetMode === 'heat' && prev.modeTag === 'coast' && rawRoom <= targetTemp - COAST_HYSTERESIS;
      if (coastNeedsHeat) {
        log(`[WARN] ${acConfig.entity_id}: glitchy internal temp (${rawInternal}°C) during coast while room=${rawRoom}°C -> waking using last valid acTemp (${prev.internal}°C)`);
        rawInternal = prev.internal;
      } else {
        log(`[HOLD] ${acConfig.entity_id}: glitchy internal temp (${rawInternal}°C), holding ${prev.setpoint}°C`);
        return prev.setpoint;
      }
    } else {
      log(`[FALLBACK] ${acConfig.entity_id}: invalid temp reading (room=${rawRoom}, internal=${rawInternal}), using ${clampedTarget}°C`);
      return clampedTarget;
    }
  }

  const base = getBaseSensorId(acConfig.entity_id);
  const now = Date.now();
  const indoorCoilFrozen = isSensorFrozen('indoor_coil', acConfig.entity_id, now);
  const hzFrozen = isSensorFrozen('hz', acConfig.entity_id, now);
  const indoorCoilTemp = indoorCoilFrozen ? NaN : Number.parseFloat(state.states[base + '_indoor_coil_temperature']?.state);
  const outdoorCoilTemp = Number.parseFloat(state.states[base + '_outdoor_coil_temperature']?.state);
  const inCoastWakeup = Boolean(sameTarget && prev.coastWokeAt && (now - prev.coastWokeAt) < COAST_WAKEUP_HOLD_MINUTES * MINUTE_MS);

  // Hold setpoint during defrost (explicit hvac_action, indoor coil < 15°C, or >=4°C intake / >=8°C indoor coil drop while compressor is running)
  const hz = hzFrozen ? NaN : Number.parseFloat(state.states[base + '_compressor_frequency']?.state);
  const compressorOff = !Number.isNaN(hz) && hz === 0;
  const isIdle = compressorOff || attributes?.hvac_action === 'idle';
  const defrostCoilMax = getIndoorCoilDefrostMaxTemp(targetTemp);
  const isIntakeDrop = !compressorOff && prev?.modeTag !== 'coast' && !inCoastWakeup && (Number.isNaN(indoorCoilTemp) || indoorCoilTemp < defrostCoilMax) && rawInternal <= prev?.internal - DEFROST_DROP_DELTA;
  const isIndoorCoilDrop = prev?.modeTag !== 'coast' && !Number.isNaN(indoorCoilTemp) && (indoorCoilTemp < 15 || (!compressorOff && indoorCoilTemp < defrostCoilMax && typeof prev?.indoorCoilTemp === 'number' && indoorCoilTemp <= prev.indoorCoilTemp - INDOOR_COIL_DEFROST_DROP_DELTA));
  if (targetMode === 'heat' && sameTarget && (attributes?.hvac_action === 'defrosting' || isIntakeDrop || isIndoorCoilDrop)) {
    const defrostReason = attributes?.hvac_action === 'defrosting'
      ? 'hvac_action'
      : (isIndoorCoilDrop
        ? (indoorCoilTemp < 15 ? 'indoorCoil<15°C' : `indoorCoilDrop(<${defrostCoilMax}°C)`)
        : `intakeDrop(<${defrostCoilMax}°C)`);
    state.roomState[acConfig.entity_id] = {
      ...prev,
      rawRoom,
      rawInternal,
      blockTime,
      lastTick: now,
      modeTag: 'defrost-hold',
      holdReason: null,
      stepReason: null,
      lastZeroHzAt: isIdle ? now : (prev.lastZeroHzAt ?? 0),
      coilHighHzSince: 0,
      defrostReason: prev.modeTag === 'defrost-hold' ? prev.defrostReason : defrostReason,
      defrostStartedAt: prev.modeTag === 'defrost-hold' ? prev.defrostStartedAt : now
    };
    return prev.setpoint;
  }

  const currentSetpoint = Number.parseFloat(attributes?.temperature);
  const resumingCoast = !prev
    && targetMode === 'heat'
    && acState?.state === 'heat'
    && currentSetpoint === minTemp
    && isIdle;

  const coastDelta = updateOutdoorTrend() === 'up' ? 0 : COAST_DELTA;
  const inCoast = (sameTarget && prev.modeTag === 'coast') || resumingCoast;
  const shouldCoast = inCoast
    ? rawRoom > targetTemp - COAST_HYSTERESIS
    : (rawRoom >= targetTemp + coastDelta || (isIdle && rawRoom >= targetTemp));
  const wakingFromCoast = targetMode === 'heat' && inCoast && !shouldCoast;

  const step = Number.parseFloat(attributes?.target_temp_step) || 0.5;
  const heatOffset = targetMode === 'heat' ? (Number.parseFloat(acConfig.heat_offset) || 0) : 0;
  const tempMultiplier = Number.parseFloat(acConfig.temp_multiplier) || 1;

  // Smooth room and internal AC temps over a 20-minute window (on coast wake-up, seed running ceiling pocket and don't pull it down while cold)
  const dtMin = sameTarget ? Math.max(0, (now - prev.lastTick) / MINUTE_MS) : 0;
  const alpha = sameTarget ? Math.min(1, dtMin / 20) : 1;
  const room = (!sameTarget || wakingFromCoast) ? rawRoom : prev.room + alpha * (rawRoom - prev.room);
  let internal = (!sameTarget || wakingFromCoast)
    ? rawInternal
    : (inCoastWakeup && rawInternal < prev.internal ? prev.internal : prev.internal + alpha * (rawInternal - prev.internal));
  if (wakingFromCoast && heatOffset < 0) {
    internal = Math.max(rawInternal, Math.min(rawInternal - heatOffset, rawRoom + COAST_WAKEUP_MAX_GAP));
  }

  const rawError = Number((targetTemp - rawRoom).toFixed(4));
  const coldSnapExcess = targetMode === 'heat' ? Math.max(0, Number((rawError - COLD_SNAP_RAMP_START_ERROR).toFixed(4))) : 0;
  const error = targetTemp - room;
  const nearTargetTaper = 0.4;
  const effectiveMultiplier = error > 0
    ? tempMultiplier * Math.max(0, Math.min(1, rawError / nearTargetTaper))
    : tempMultiplier;

  const inFastWarmup = sameTarget && prev.modeTag === 'fast-warmup';
  const warmupThreshold = inFastWarmup ? FAST_WARMUP_DELTA - FAST_WARMUP_HYSTERESIS : FAST_WARMUP_DELTA;
  const maxStepupHz = CRUISE_MAX_STEPUP_HZ + coldSnapExcess * COLD_SNAP_HZ_PER_DEGREE;
  const overheatTemp = Math.min(COIL_OVERHEAT_MAX, Number((getCoilOverheatTemp(targetTemp) + coldSnapExcess * COLD_SNAP_COIL_DEG_PER_DEGREE).toFixed(2)));

  const resumingActive = !prev
    && acState?.state === targetMode
    && !Number.isNaN(currentSetpoint)
    && currentSetpoint > minTemp
    && currentSetpoint < maxTemp;
  const allowFastWarmup = (!sameTarget && !resumingActive) || prev?.modeTag === 'coast' || inFastWarmup;

  let nextSetpoint;
  let lastChange;
  let modeTag = 'cruise';
  let holdReason = null;
  let coilHoldReason = null;
  let stepReason = null;
  let coilHighHzSince = 0;

  if (targetMode === 'heat' && rawError >= warmupThreshold && allowFastWarmup) {
    // Blast at maxTemp only on cold starts / coast wake when room is >= 1.0°C below target (exit only below 0.8°C)
    nextSetpoint = maxTemp;
    lastChange = prev?.setpoint !== nextSetpoint ? now : (prev?.lastChange ?? now);
    modeTag = 'fast-warmup';
  } else if (targetMode === 'heat' && shouldCoast) {
    // Drop to minTemp floor at target when outdoor temp is rising (or idle), otherwise at target + 0.3°C; exit only below target - 0.2°C
    nextSetpoint = minTemp;
    lastChange = prev?.setpoint !== nextSetpoint ? now : (prev?.lastChange ?? now);
    modeTag = 'coast';
  } else {
    // Cruise band: adjust relative to smoothed AC temp, max 0.5°C per 5 minutes (also rate-limit from current setpoint on restart)
    const desired = Math.min(maxTemp, Math.max(minTemp, internal + heatOffset + error * effectiveMultiplier));

    const jumpDirect = (!sameTarget && !resumingActive)
      || prev?.modeTag === 'fast-warmup'
      || prev?.modeTag === 'coast';
    if (jumpDirect) {
      nextSetpoint = Number((Math.round(desired / step) * step).toFixed(1));
      lastChange = nextSetpoint !== prev?.setpoint ? now : (prev?.lastChange ?? now);
    } else {
      const baseSetpoint = resumingActive ? currentSetpoint : prev.setpoint;
      const minSinceChange = resumingActive ? RATE_LIMIT_MINUTES : Math.max(0, (now - prev.lastChange) / MINUTE_MS);
      const diff = desired - baseSetpoint;
      const holdWakeupDip = inCoastWakeup && diff < 0 && rawError > 0;
      const holdPreDefrostIdle = isIdle && !Number.isNaN(indoorCoilTemp) && indoorCoilTemp >= 35 && diff > 0;
      const holdHighHz = targetMode === 'heat' && !Number.isNaN(hz) && hz >= maxStepupHz && diff > 0;
      const holdFrost = targetMode === 'heat' && !Number.isNaN(outdoorCoilTemp) && outdoorCoilTemp < OUTDOOR_COIL_FROST_HOLD_TEMP && rawError < COLD_SNAP_RAMP_START_ERROR && diff > 0;
      const holdExitUp = sameTarget && (prev.modeTag === 'defrost-hold' || prev.modeTag === 'coil-hold') && diff > 0;
      if (minSinceChange < RATE_LIMIT_MINUTES || Math.abs(diff) < step * CRUISE_DEADBAND_RATIO || holdWakeupDip || holdPreDefrostIdle || holdHighHz || holdFrost || holdExitUp) {
        nextSetpoint = baseSetpoint;
        lastChange = holdExitUp ? now : (resumingActive ? 0 : prev.lastChange);
        if (Math.abs(diff) >= step * CRUISE_DEADBAND_RATIO) {
          const activeHolds = [];
          if (holdFrost) { activeHolds.push('frost'); }
          if (holdHighHz) { activeHolds.push(`hz(${Math.round(maxStepupHz)})`); }
          if (holdPreDefrostIdle) { activeHolds.push('preDefrostIdle'); }
          if (holdWakeupDip) { activeHolds.push('coastWakeup'); }
          if (holdExitUp) { activeHolds.push('exitCooldown'); }
          holdReason = activeHolds.join('+') || null;
        }
      } else {
        const delta = Math.max(-step, Math.min(step, diff));
        nextSetpoint = Number((Math.round((baseSetpoint + delta) / step) * step).toFixed(1));
        lastChange = nextSetpoint !== baseSetpoint ? now : (resumingActive ? 0 : prev.lastChange);
      }
    }
  }

  // Block upward setpoint steps (and tame fast-warmup / severe coil overheat) when coil/ceiling is saturated
  if (targetMode === 'heat' && (sameTarget || resumingActive) && modeTag !== 'coast') {
    const holdSetpoint = resumingActive ? currentSetpoint : prev.setpoint;
    const holdLastChange = resumingActive ? 0 : prev.lastChange;
    const poolDeltaCfg = Number.parseFloat(acConfig.ceiling_pool_delta);
    const ceilingOn = Number.isNaN(poolDeltaCfg) ? DEFAULT_CEILING_POOL_DELTA : poolDeltaCfg;
    const isSaturated = (prev?.modeTag === 'coil-hold' && isIdle)
      || (!Number.isNaN(indoorCoilTemp)
        ? (prev?.modeTag === 'coil-hold' ? indoorCoilTemp >= overheatTemp - 4 : indoorCoilTemp >= overheatTemp)
        : (prev?.modeTag === 'coil-hold' ? (rawInternal - rawRoom) >= ceilingOn - 2 : (rawInternal - rawRoom) >= ceilingOn));

    if (isSaturated) {
      coilHoldReason = (prev?.modeTag === 'coil-hold' && isIdle)
        ? 'idleHold'
        : (!Number.isNaN(indoorCoilTemp) ? `indoorCoil>=${overheatTemp}°C` : `ceilingGap>=${ceilingOn}°C`);
      if (prev?.modeTag === 'fast-warmup') {
        const capped = Math.min(nextSetpoint, holdSetpoint, Math.max(minTemp, Number((Math.round(rawInternal / step) * step).toFixed(1))));
        nextSetpoint = capped;
        lastChange = capped !== holdSetpoint ? now : holdLastChange;
        if (capped !== holdSetpoint) { stepReason = 'coilSaturated'; }
      } else if (nextSetpoint >= holdSetpoint) {
        const severeOverheat = !Number.isNaN(indoorCoilTemp) && !isIdle && indoorCoilTemp >= overheatTemp + COIL_STEPDOWN_DELTA;
        const highHzPlateau = !isIdle
          && rawError < COLD_SNAP_RAMP_START_ERROR
          && !Number.isNaN(hz) && hz >= CRUISE_MAX_STEPUP_HZ
          && !Number.isNaN(indoorCoilTemp) && indoorCoilTemp >= overheatTemp;
        if (highHzPlateau) {
          coilHighHzSince = (sameTarget && prev?.coilHighHzSince) ? prev.coilHighHzSince : now;
        }
        const sustainedHighHz = highHzPlateau && (now - coilHighHzSince) >= COIL_HIGH_HZ_STEPDOWN_MINUTES * MINUTE_MS;
        const minSinceHoldChange = resumingActive ? RATE_LIMIT_MINUTES : Math.max(0, (now - holdLastChange) / MINUTE_MS);
        if ((severeOverheat || sustainedHighHz) && minSinceHoldChange >= RATE_LIMIT_MINUTES && holdSetpoint > minTemp) {
          nextSetpoint = Number((Math.max(minTemp, holdSetpoint - step)).toFixed(1));
          lastChange = now;
          coilHighHzSince = 0;
          stepReason = severeOverheat
            ? `coilOverheat(${Number((overheatTemp + COIL_STEPDOWN_DELTA).toFixed(1))}°C)`
            : `coilHighHz(${CRUISE_MAX_STEPUP_HZ}Hz/${COIL_HIGH_HZ_STEPDOWN_MINUTES}m)`;
        } else {
          nextSetpoint = holdSetpoint;
          lastChange = holdLastChange;
        }
      }
      holdReason = null;
      modeTag = 'coil-hold';
    }
  }

  state.roomState[acConfig.entity_id] = {
    room,
    internal,
    rawRoom,
    rawInternal,
    setpoint: nextSetpoint,
    targetTemp,
    targetMode,
    fan: sameTarget ? prev?.fan : undefined,
    fanReason: sameTarget ? prev?.fanReason : null,
    fanOverride: sameTarget ? Boolean(prev?.fanOverride) : false,
    ceilingHighActive: sameTarget ? Boolean(prev?.ceilingHighActive) : false,
    blockTime,
    lastTick: now,
    lastChange,
    modeTag,
    holdReason,
    coilHoldReason,
    stepReason,
    coldSnapActive: coldSnapExcess > 0,
    maxStepupHz,
    overheatTemp,
    indoorCoilTemp: Number.isNaN(indoorCoilTemp) ? (indoorCoilFrozen ? undefined : prev?.indoorCoilTemp) : indoorCoilTemp,
    fanChangedAt: sameTarget ? prev?.fanChangedAt : 0,
    lastZeroHzAt: isIdle ? now : (sameTarget ? (prev?.lastZeroHzAt ?? 0) : 0),
    coilHighHzSince,
    coastWokeAt: wakingFromCoast ? now : (sameTarget && modeTag !== 'coast' ? (prev?.coastWokeAt ?? 0) : 0),
    defrostReason: null,
    defrostStartedAt: 0
  };
  return nextSetpoint;
}

// Compute low/medium/high fan speed from configurable per-AC thresholds, ceiling pooling, and demand
export function getEffectiveFan(acConfig, targetFan, targetTemp, targetMode, useSensor = true, maxFan = 'high') {
  if (targetFan !== 'auto' || !acConfig.temp_sensor || !useSensor || !['heat', 'cool'].includes(targetMode)) {
    return targetFan;
  }

  const rs = state.roomState[acConfig.entity_id];
  const rawRoom = rs?.rawRoom ?? Number.parseFloat(state.states[acConfig.temp_sensor]?.state);
  if (Number.isNaN(rawRoom)) {
    return targetFan;
  }

  const prevFan = rs?.fan;
  const prevCeilingHigh = Boolean(rs?.ceilingHighActive);
  const demand = Number((targetMode === 'heat' ? targetTemp - rawRoom : rawRoom - targetTemp).toFixed(4));
  const alreadyOverMaxFan = Boolean(prevFan && (FAN_RANKS[prevFan] ?? FAN_RANKS.low) > (FAN_RANKS[maxFan] ?? FAN_RANKS.high));
  const overrideMaxFan = targetMode === 'heat' && (demand >= MAX_FAN_OVERRIDE_ERROR || (alreadyOverMaxFan && demand >= MAX_FAN_OVERRIDE_ERROR - FAN_HYSTERESIS));
  const effectiveMaxFan = overrideMaxFan ? 'high' : maxFan;

  const base = getBaseSensorId(acConfig.entity_id);
  const now = Date.now();
  const hz = isSensorFrozen('hz', acConfig.entity_id, now) ? NaN : Number.parseFloat(state.states[base + '_compressor_frequency']?.state);
  const hvacAction = state.states[acConfig.entity_id]?.attributes?.hvac_action;
  const compressorOff = hvacAction === 'idle' || (!Number.isNaN(hz) && hz === 0);
  if (rs && compressorOff) {
    rs.lastZeroHzAt = now;
  }
  if (rs?.modeTag === 'defrost-hold' && prevFan) {
    const clampedDefrostFan = clampFan(prevFan, effectiveMaxFan);
    rs.fanOverride = Boolean(overrideMaxFan && (FAN_RANKS[clampedDefrostFan] ?? 0) > (FAN_RANKS[maxFan] ?? FAN_RANKS.high));
    return clampedDefrostFan;
  }

  const indoorCoilTemp = isSensorFrozen('indoor_coil', acConfig.entity_id, now) ? NaN : (rs?.indoorCoilTemp ?? Number.parseFloat(state.states[base + '_indoor_coil_temperature']?.state));
  const rawInternal = rs?.rawInternal ?? Number.parseFloat(state.states[acConfig.entity_id]?.attributes?.current_temperature);
  const isIdle = rs?.modeTag === 'coast' || (demand <= 0 && compressorOff);

  const poolDeltaCfg = Number.parseFloat(acConfig.ceiling_pool_delta);
  const ceilingOn = Number.isNaN(poolDeltaCfg) ? DEFAULT_CEILING_POOL_DELTA : poolDeltaCfg;
  const ceilingOff = ceilingOn - 3;

  const highHzCfg = Number.parseFloat(acConfig.fan_high_hz);
  const highHzOn = Number.isNaN(highHzCfg) ? DEFAULT_FAN_HIGH_HZ : highHzCfg;
  const highHzOff = Math.max(FAN_MED_HZ, highHzOn - 10);
  const inStartupSurge = Boolean(rs?.lastZeroHzAt && (now - rs.lastZeroHzAt) < FAN_STARTUP_SURGE_MINUTES * MINUTE_MS);

  const overheatTemp = getCoilOverheatTemp(targetTemp);
  const hasOverheat = targetMode === 'heat' && !Number.isNaN(indoorCoilTemp);
  const overheatOff = overheatTemp - COIL_OVERHEAT_RELEASE_DELTA;
  const activeHeating = targetMode === 'heat' && (!hvacAction || hvacAction === 'heating') && rawRoom < targetTemp;
  const ceilingGap = activeHeating && !Number.isNaN(rawInternal) ? rawInternal - rawRoom : 0;

  let fan;
  let fanReason = null;
  let nextCeilingHigh = false;
  if (isIdle) {
    fan = 'low';
    fanReason = rs?.modeTag === 'coast' ? 'coast' : 'idle';
  } else if (compressorOff && demand > 0 && prevFan && prevFan !== 'low' && demand < FAST_WARMUP_DELTA) {
    // Hold active cruise fan during brief 0 Hz pauses while still below target (prevents high -> low -> high churn & startup indoor-coil spikes)
    fan = prevFan;
    fanReason = 'pauseHold';
    nextCeilingHigh = prevCeilingHigh;
  } else {
    const highByDemand = demand >= FAST_WARMUP_DELTA || (prevFan === 'high' && demand >= FAST_WARMUP_DELTA - FAN_HYSTERESIS);
    const highByHz = !Number.isNaN(hz) && ((!inStartupSurge && hz >= highHzOn) || (prevFan === 'high' && hz >= highHzOff));
    const highByCeiling = ceilingGap >= ceilingOn || (prevCeilingHigh && prevFan === 'high' && ceilingGap >= ceilingOff);
    const highByCoil = hasOverheat && (indoorCoilTemp >= overheatTemp || (prevFan === 'high' && indoorCoilTemp >= overheatOff));
    nextCeilingHigh = highByCeiling;

    const medByDemand = demand >= COAST_DELTA || (prevFan === 'medium' && demand >= COAST_DELTA - FAN_HYSTERESIS);
    const medByHz = !Number.isNaN(hz) && (hz >= FAN_MED_HZ || (prevFan === 'medium' && hz >= FAN_MED_HZ_RELEASE));

    if (highByDemand || highByHz || highByCeiling || highByCoil) {
      fan = 'high';
      fanReason = [highByCoil && 'coil', highByHz && 'hz', highByCeiling && 'ceiling', highByDemand && 'demand'].filter(Boolean).join('+');
    } else if (medByDemand || medByHz) {
      fan = 'medium';
      fanReason = [medByHz && 'hz', medByDemand && 'demand'].filter(Boolean).join('+');
    } else {
      fan = 'low';
      fanReason = 'lowLoad';
    }
  }

  // Enforce a 5-minute hold between fan changes (bypassed for fast-warmup or coast)
  const bypassHold = isIdle || rs?.modeTag === 'coast' || rs?.modeTag === 'fast-warmup';
  if (prevFan && fan !== prevFan && !bypassHold && rs?.fanChangedAt && (now - rs.fanChangedAt) < FAN_HOLD_MINUTES * MINUTE_MS) {
    fan = prevFan;
    fanReason = 'hold';
  }

  const unclampedFan = fan;
  fan = clampFan(fan, effectiveMaxFan);
  if (fan !== unclampedFan) {
    fanReason = `capped(${effectiveMaxFan})`;
  }
  const fanOverride = Boolean(overrideMaxFan && (FAN_RANKS[fan] ?? 0) > (FAN_RANKS[maxFan] ?? FAN_RANKS.high));

  if (rs) {
    if (fan !== prevFan) {
      rs.fanChangedAt = now;
    }
    rs.fan = fan;
    rs.fanReason = fanOverride ? `${fanReason}+override` : fanReason;
    rs.fanOverride = fanOverride;
    rs.ceilingHighActive = fan === 'high' && nextCeilingHigh;
  }
  return fan;
}

// Find the active schedule block for an AC at the given HH:MM and weekday (specific AC & specific days beat 'all')
export function getTargetBlock(acEntityId, timeStr, dayStr = getLocalDayStr()) {
  const acBlocks = state.config.schedule.filter(block => block.ac === 'all' || block.ac === acEntityId);
  if (!acBlocks.length) {
    return null;
  }

  const hasDay = (block, day) => !block.days || block.days.includes(day);
  const specificity = block => (block.ac !== 'all' ? 2 : 0) + (block.days && block.days.length < 7 ? 1 : 0);
  const sortBlocks = list => list.sort((a, b) => a.time.localeCompare(b.time) || (specificity(a) - specificity(b)));

  // Check today's blocks up to timeStr
  const todayMatches = sortBlocks(acBlocks.filter(b => hasDay(b, dayStr) && b.time <= timeStr));
  if (todayMatches.length) {
    return todayMatches.at(-1);
  }

  // Before today's first block: wrap back to the most recent previous day that has blocks
  const startIdx = ALL_DAYS.indexOf(dayStr);
  for (let offset = 1; offset <= 7; offset++) {
    const prevDay = ALL_DAYS[(startIdx - offset + 7) % 7];
    const prevMatches = sortBlocks(acBlocks.filter(b => hasDay(b, prevDay)));
    if (prevMatches.length) {
      return prevMatches.at(-1);
    }
  }
  return null;
}

// Return entity IDs of configured ACs that are currently on
function getActiveAcs() {
  return state.config.acs
    .map(ac => ac.entity_id)
    .filter(id => {
      const acState = state.states[id]?.state;
      return acState && !['off', 'unavailable', 'unknown'].includes(acState);
    });
}

// ============================================================================
// Unified Data Health Monitor (Checks 1-7: repeats every 20m, auto-clears)
// ============================================================================
function clearHealthAlert(key, actions, ws = null) {
  const entry = state.healthAlerts[key];
  if (!entry) {
    return;
  }
  if (entry.lastNotifiedAt > 0) {
    if (actions) {
      actions.clearHealthAlerts.push(entry.tag);
    } else if (ws) {
      callService(ws, 'notify', 'notify', null, { message: 'clear_notification', data: { tag: entry.tag } });
    }
  }
  delete state.healthAlerts[key];
}

function dismissHealthAlertsFor(ws, entityId) {
  const now = Date.now();
  for (const [key, entry] of Object.entries(state.healthAlerts)) {
    if (key.endsWith(`:${entityId}`) || entry.entityId === entityId) {
      entry.lastNotifiedAt = now;
      callService(ws, 'notify', 'notify', null, { message: 'clear_notification', data: { tag: entry.tag } });
    }
  }
}

function trackHealth(key, fault, val, cfg, now, actions) {
  if (!fault) {
    clearHealthAlert(key, actions);
    return;
  }
  const tag = `ac_health_${key.replace(/[^a-zA-Z0-9_]/g, '_')}`;
  const prev = state.healthAlerts[key];
  if (!prev || (cfg.resetOnChange && prev.val !== val)) {
    if (prev) {
      clearHealthAlert(key, actions);
    }
    state.healthAlerts[key] = { val, since: now, lastNotifiedAt: 0, tag, entityId: cfg.entityId };
  } else {
    prev.val = val;
  }
  const entry = state.healthAlerts[key];
  const repeatMinutes = HEALTH_SEVERITY[cfg.sev]?.repeat ?? HEALTH_ALERT_REPEAT_MINUTES;
  const due = entry.lastNotifiedAt === 0 || (now - entry.lastNotifiedAt) >= repeatMinutes * MINUTE_MS;
  if ((now - entry.since) >= cfg.debounce * MINUTE_MS && due) {
    const mins = Math.round((now - entry.since) / MINUTE_MS);
    entry.lastNotifiedAt = now;
    const msg = cfg.msg(mins);
    log(`[WARN] [${cfg.sev}] ${cfg.title}: ${msg}`);
    actions.healthAlerts.push({ tag, severity: cfg.sev, icon: cfg.icon, title: cfg.title, message: msg, actions: cfg.actions });
  }
}

function evaluateDataHealth(timeStr, now, actions) {
  const reloadBtn = id => ({ action: `AC_HEALTH_RELOAD:${id}`, title: 'Reload integration' });
  const restartBtn = id => ({ action: `AC_HEALTH_RESTART:${id}`, title: 'Restart AC' });
  const isUnavail = v => v === 'unavailable' || v === 'unknown';

  for (const ac of state.config.acs) {
    const id = ac.entity_id;
    const target = getTargetBlock(id, timeStr);
    const runtimeKeys = [`ac_temp:${id}`, `indoor_coil:${id}`, `hz:${id}`, `kwh:${id}`];
    if (!target) {
      for (const k of [`ac_offline:${id}`, `room_sensor:${id}`, ...runtimeKeys]) {
        clearHealthAlert(k, actions);
      }
      continue;
    }

    const s = state.states[id];
    const name = s?.attributes?.friendly_name || id;
    const acOffline = !s || isUnavail(s.state);

    // 1. AC offline (HIGH, 5m)
    trackHealth(`ac_offline:${id}`, acOffline, s?.state || 'missing', {
      debounce: OFFLINE_DEBOUNCE_MINUTES, sev: 'HIGH', icon: 'mdi:air-conditioner', entityId: id,
      title: `${name} offline`, actions: [reloadBtn(id)],
      msg: m => `Offline ${m}m (${s?.state || 'missing'}). Reload, check Wi-Fi, or flip breaker.`
    }, now, actions);

    // 2. External room temp sensor offline/stale >2h (MEDIUM, 5m)
    const roomErr = (ac.temp_sensor && target.mode !== 'off') ? getSensorError(ac.temp_sensor) : null;
    trackHealth(`room_sensor:${id}`, Boolean(roomErr), 'err', {
      debounce: OFFLINE_DEBOUNCE_MINUTES, sev: 'MEDIUM', icon: 'mdi:thermometer-off', entityId: ac.temp_sensor,
      title: `${name} sensor offline`, actions: ac.temp_sensor ? [reloadBtn(ac.temp_sensor)] : [],
      msg: () => `${roomErr} — using AC temp. Check battery.`
    }, now, actions);

    if (acOffline || target.mode !== 'heat' || s.state !== 'heat') {
      for (const k of runtimeKeys) {
        clearHealthAlert(k, actions);
      }
      continue;
    }

    const base = getBaseSensorId(id);
    const overheat = getCoilOverheatTemp(Number.parseFloat(target.temp));
    const acTemp = Number.parseFloat(s.attributes?.current_temperature);
    const room = Number.parseFloat(state.states[ac.temp_sensor]?.state);
    const indoorCoilState = state.states[`${base}_indoor_coil_temperature`]?.state;
    const compressorHzState = state.states[`${base}_compressor_frequency`]?.state;
    const energyKwhState = state.states[`${base}_total_energy_consumption`]?.state;
    const indoorCoilTemp = Number.parseFloat(indoorCoilState);
    const hz = Number.parseFloat(compressorHzState);
    const kwh = Number.parseFloat(energyKwhState);

    // 3. AC internal temp (acTemp) glitchy or frozen (HIGH, 20m)
    const acGlitch = acTemp < 5 || acTemp > 40;
    const acFrozen = (hz >= 25 && indoorCoilTemp >= 35 && acTemp <= room + 2.5) || (hz === 0 && acTemp >= indoorCoilTemp + 1.5);
    trackHealth(`ac_temp:${id}`, acGlitch || acFrozen, acTemp, {
      debounce: STUCK_SENSOR_MINUTES, resetOnChange: !acGlitch, sev: 'HIGH', icon: 'mdi:thermometer-alert', entityId: id,
      title: `${name} acTemp stuck`, actions: [restartBtn(id), reloadBtn(id)],
      msg: m => `Stuck at ${acTemp}°C for ${m}m (room ${room}, indoor coil ${indoorCoilTemp}°C, ${hz}Hz). Restart AC, reload, or flip breaker.`
    }, now, actions);

    // 4. Indoor coil temp unavailable or frozen (HIGH, 20m; ignored by control once frozen)
    const indoorCoilUnavailable = isUnavail(indoorCoilState);
    const trulyIdle = (hz === 0 || s.attributes?.hvac_action === 'idle') && !(acTemp > room + 3);
    trackHealth(`indoor_coil:${id}`, indoorCoilUnavailable || indoorCoilTemp < 15 || (indoorCoilTemp >= overheat && trulyIdle), indoorCoilUnavailable ? 'unavail' : indoorCoilTemp, {
      debounce: STUCK_SENSOR_MINUTES, resetOnChange: !indoorCoilUnavailable, sev: 'HIGH', icon: 'mdi:radiator-disabled', entityId: id,
      title: `${name} indoor coil stuck`, actions: [reloadBtn(id), restartBtn(id)],
      msg: m => `${indoorCoilUnavailable ? indoorCoilState : `Stuck at ${indoorCoilTemp}°C`} for ${m}m (ceiling fallback). Reload, restart AC, or flip breaker.`
    }, now, actions);

    // 5. Compressor Hz unavailable or frozen (MEDIUM, 20m; ignored by control once frozen)
    const hzUnavail = isUnavail(compressorHzState);
    const hzZeroHot = hz === 0 && indoorCoilTemp >= 35 && (s.attributes?.hvac_action === 'heating' || acTemp > room + 3);
    const hzHighCold = hz >= 25 && indoorCoilTemp >= 15 && indoorCoilTemp < 28 && indoorCoilTemp <= acTemp + 1.5;
    trackHealth(`hz:${id}`, hzUnavail || hzZeroHot || hzHighCold, hzUnavail ? 'unavail' : hz, {
      debounce: STUCK_SENSOR_MINUTES, resetOnChange: !hzUnavail, sev: 'MEDIUM', icon: 'mdi:sine-wave', entityId: id,
      title: `${name} Hz stuck`, actions: [reloadBtn(id), restartBtn(id)],
      msg: m => `${hzUnavail ? compressorHzState : `Stuck at ${hz}Hz`} for ${m}m (ignoring Hz). Reload, restart AC, or flip breaker.`
    }, now, actions);

    // 6. Energy counter (kWh) unavailable or frozen while heating (LOW, 20m)
    const kwhUnavail = isUnavail(energyKwhState);
    trackHealth(`kwh:${id}`, kwhUnavail || (!Number.isNaN(kwh) && (hz >= 20 || indoorCoilTemp >= 35)), kwhUnavail ? 'unavail' : kwh, {
      debounce: STUCK_SENSOR_MINUTES, resetOnChange: !kwhUnavail, sev: 'LOW', icon: 'mdi:flash-alert', entityId: id,
      title: `${name} kWh frozen`, actions: [reloadBtn(id)],
      msg: m => `${kwhUnavail ? energyKwhState : `Stuck at ${kwh} kWh`} for ${m}m (heating OK). Reload integration.`
    }, now, actions);
  }

  // 7. Outdoor temp sensor offline/stale >8h (LOW, 5m)
  const outId = state.config.outdoor_temp;
  const outErr = outId ? getSensorError(outId, MAX_OUTDOOR_AGE_HOURS) : null;
  trackHealth('outdoor_temp', Boolean(outErr), 'err', {
    debounce: OFFLINE_DEBOUNCE_MINUTES, sev: 'LOW', icon: 'mdi:weather-cloudy-alert', entityId: outId,
    title: 'Outdoor temp offline', actions: outId ? [reloadBtn(outId)] : [],
    msg: () => `${outErr} — heating OK. Check battery.`
  }, now, actions);
  const outAlert = state.healthAlerts.outdoor_temp;
  if (outErr && outAlert && (now - outAlert.since) >= OFFLINE_DEBOUNCE_MINUTES * MINUTE_MS) {
    state.outdoorTrend = null;
  }
}

// Shut down active ACs and notify with the given reason
function shutdownActiveAcs(ws, reason, timeStr, isHeartbeat) {
  state.lastScheduleKeys = {};
  state.roomState = {};
  state.copStats = {};
  state.presetNotified.clear();
  for (const key of Object.keys(state.healthAlerts)) {
    clearHealthAlert(key, null, ws);
  }
  const activeAcs = getActiveAcs();

  if (activeAcs.length > 0) {
    log(`[SHUTDOWN] ${reason} -> turning off ${activeAcs.join(', ')}`);
    ensureSilent(ws, activeAcs);
    callService(ws, 'climate', 'turn_off', activeAcs);
    callService(ws, 'notify', 'notify', null, {
      title: `🛑 Turning OFF the AC (${timeStr})`,
      message: `Reason: ${reason}`
    });
  } else if (isHeartbeat) {
    log(`[SKIP] ${reason} (all ACs already off)`);
  }
}

// Check presence and open windows; shut down active ACs or prompt user when away
function handleShutdownIfNeeded(ws, timeStr, now, isHeartbeat) {
  const isGuest = Boolean(state.config.guest && state.states[state.config.guest]?.state === 'on');
  const rawZone = state.states[state.config.zone]?.state;
  const parsedZone = Number.parseFloat(rawZone);
  const zoneUnknown = Boolean(state.config.zone && Number.isNaN(parsedZone));
  if (zoneUnknown) {
    log(`[WARN] Zone (${state.config.zone}) state is ${rawZone ?? 'missing'} — assuming home`);
  }
  const zoneCount = Number.isNaN(parsedZone) ? 0 : parsedZone;
  const isHome = Boolean(!state.config.zone || zoneUnknown || zoneCount > 0 || isGuest);
  if (isHeartbeat) {
    log(`[HEARTBEAT] time=${timeStr} zone=${state.config.zone || 'none'} rawState=${rawZone ?? 'missing'} count=${zoneCount} guest=${isGuest} isHome=${isHome}${getOutdoorTempInfo()}${getBackupHeaterInfo(now)}`);
  }

  // Clear away prompt and reset decision once someone is back home
  if (isHome && (state.awayDecision !== null || state.lastAwayPromptAt > 0)) {
    state.awayDecision = null;
    state.lastAwayPromptAt = 0;
    saveAwayState();
    clearAwayPrompt(ws);
  }

  // Open windows shut down ACs only after staying open for 3 continuous minutes
  for (const w of state.config.windows) {
    if (state.states[w]?.state === 'on') {
      if (!state.windowOpenSince[w]) {
        state.windowOpenSince[w] = now;
      }
    } else {
      delete state.windowOpenSince[w];
    }
  }
  const openWindows = state.config.windows.filter(
    w => state.windowOpenSince[w] && (now - state.windowOpenSince[w]) >= WINDOW_DEBOUNCE_MINUTES * MINUTE_MS
  );
  if (openWindows.length > 0) {
    const reason = `Open window(s): ${openWindows.map(w => state.states[w].attributes.friendly_name || w).join(', ')}`;
    shutdownActiveAcs(ws, reason, timeStr, isHeartbeat);
    return { shutdown: true, isHome, openWindow: true };
  }

  if (isHome) {
    return { shutdown: false, isHome: true, openWindow: false };
  }

  // House is empty: act on user's decision, or prompt once while keeping AC on by default
  if (state.awayDecision === 'off') {
    shutdownActiveAcs(ws, `House is empty (zone=${zoneCount}, guest=${isGuest})`, timeStr, isHeartbeat);
    return { shutdown: true, isHome: false, openWindow: false };
  }

  if (state.awayDecision === 'keep') {
    return { shutdown: false, isHome: false, openWindow: false };
  }

  const activeAcs = getActiveAcs();

  if (activeAcs.length > 0 && state.lastAwayPromptAt === 0) {
    state.lastAwayPromptAt = now;
    saveAwayState();
    sendAwayPrompt(ws, timeStr);
  }

  return { shutdown: false, isHome: false, openWindow: false };
}

// Suggest turning the backup heater ON when rooms stay <= target - 1.8°C for 20m, or OFF when recovered (>= target - 0.2°C) or away
function evaluateBackupHeater(ws, timeStr, now, isHome) {
  const entityId = state.config.backup_heater;
  if (!entityId) {
    return;
  }
  const backupEntity = state.states[entityId];
  if (!backupEntity || ['unavailable', 'unknown'].includes(backupEntity.state)) {
    return;
  }

  const isOn = isBackupHeaterOn(backupEntity);
  const name = backupEntity.attributes?.friendly_name || entityId;
  const bs = state.backupState;

  const heatingRooms = [];
  for (const ac of state.config.acs) {
    const target = getTargetBlock(ac.entity_id, timeStr);
    if (!target || target.mode !== 'heat' || !ac.temp_sensor || getSensorError(ac.temp_sensor)) {
      continue;
    }
    const temp = Number.parseFloat(state.states[ac.temp_sensor]?.state);
    const targetTemp = Number.parseFloat(target.temp);
    if (!Number.isNaN(temp) && !Number.isNaN(targetTemp)) {
      const acName = state.states[ac.entity_id]?.attributes?.friendly_name || ac.entity_id;
      heatingRooms.push({ name: acName, temp, targetTemp, deficit: Number((targetTemp - temp).toFixed(4)) });
    }
  }

  // Backup heater is OFF: ask to turn ON if any heating room stays <= target - 1.8°C for 20m while home
  if (!isOn) {
    if (!isHome || !heatingRooms.length) {
      clearBackupPrompt(ws, true);
      return;
    }
    const worst = heatingRooms.reduce((a, b) => (b.deficit > a.deficit ? b : a));
    if (worst.deficit < BACKUP_ON_DELTA) {
      clearBackupPrompt(ws, true);
      return;
    }
    if (!bs.coldSince) {
      bs.coldSince = now;
      log(`[BACKUP] Cold timer started: ${worst.name} at ${worst.temp}°C (target ${worst.targetTemp}°C, gap ${worst.deficit.toFixed(2)}°C >= ${BACKUP_ON_DELTA}°C; will prompt in ${BACKUP_COLD_MINUTES}m)`);
    }
    if ((now - bs.coldSince) < BACKUP_COLD_MINUTES * MINUTE_MS) {
      return;
    }
    const isNew = bs.promptType !== 'on';
    const gotColder = bs.promptTemp !== null && worst.temp <= Number((bs.promptTemp - BACKUP_REASK_STEP).toFixed(4));
    const timedOut = !bs.declined && (now - bs.promptAt) >= BACKUP_REASK_MINUTES * MINUTE_MS;
    if (isNew || gotColder || timedOut) {
      bs.promptType = 'on';
      bs.promptAt = now;
      bs.promptTemp = worst.temp;
      bs.declined = false;
      const mins = Math.round((now - bs.coldSince) / MINUTE_MS);
      sendBackupPrompt(
        ws,
        `🥶 ACs can't keep up (${timeStr})`,
        `${worst.name} is ${worst.temp}°C (target ${worst.targetTemp}°C) for ${mins}m. Turn ON ${name}?`,
        'AC_BACKUP_ON',
        'Yes, turn ON',
        'AC_BACKUP_NO_ON',
        'No'
      );
    }
    return;
  }

  // Backup heater is ON: clear cold timer and ask to turn OFF when everyone leaves or all heating rooms recover
  bs.coldSince = 0;

  if (!isHome) {
    const isNew = bs.promptType !== 'off_away';
    const timedOut = !bs.declined && (now - bs.promptAt) >= BACKUP_REASK_MINUTES * MINUTE_MS;
    if (isNew || timedOut) {
      bs.promptType = 'off_away';
      bs.promptAt = now;
      bs.promptTemp = null;
      bs.declined = false;
      sendBackupPrompt(
        ws,
        `🏠 Left the house — ${name} is ON (${timeStr})`,
        `Everyone left the house. Turn OFF ${name}?`,
        'AC_BACKUP_OFF',
        'Yes, turn OFF',
        'AC_BACKUP_NO_OFF',
        'No, keep ON'
      );
    }
    return;
  }

  const allRecovered = heatingRooms.length > 0 && heatingRooms.every(r => r.deficit <= BACKUP_OFF_DELTA);
  if (!allRecovered) {
    clearBackupPrompt(ws);
    return;
  }

  const minTemp = Math.min(...heatingRooms.map(r => r.temp));
  const warmStep = bs.declined ? BACKUP_REASK_STEP * 2 : BACKUP_REASK_STEP;
  const isNew = bs.promptType !== 'off_warm';
  const gotWarmer = bs.promptTemp !== null && minTemp >= Number((bs.promptTemp + warmStep).toFixed(4));
  const timedOut = !bs.declined && (now - bs.promptAt) >= (BACKUP_REASK_MINUTES / 2) * MINUTE_MS;
  if (isNew || gotWarmer || timedOut) {
    bs.promptType = 'off_warm';
    bs.promptAt = now;
    bs.promptTemp = minTemp;
    bs.declined = false;
    const summary = heatingRooms.map(r => `${r.name} ${r.temp}°C`).join(', ');
    sendBackupPrompt(
      ws,
      `🔥 Rooms warmed up — ${name} is ON (${timeStr})`,
      `${summary}. Turn OFF ${name}?`,
      'AC_BACKUP_OFF',
      'Yes, turn OFF',
      'AC_BACKUP_NO_OFF',
      'No, keep ON'
    );
  }
}

// Evaluate one AC against its schedule block and queue any required commands into actions
function evaluateSingleAc(ac, timeStr, now, isHeartbeat, actions) {
  const target = getTargetBlock(ac.entity_id, timeStr);
  if (!target) {
    if (isHeartbeat) {
      log(`[SKIP] ${ac.entity_id}: no matching schedule block at ${timeStr}`);
    }
    return;
  }

  const s = state.states[ac.entity_id];

  // Skip offline ACs (health alerts are handled centrally in evaluateDataHealth)
  if (!s || ['unavailable', 'unknown'].includes(s.state)) {
    if (isHeartbeat) {
      const since = state.healthAlerts[`ac_offline:${ac.entity_id}`]?.since;
      const offlineMins = since ? Math.round((now - since) / MINUTE_MS) : 0;
      log(`[SKIP] ${ac.entity_id}: offline (state=${s?.state || 'missing'}, ${offlineMins}m)`);
    }
    return;
  }

  // Handle scheduled off block for this AC
  if (target.mode === 'off') {
    delete state.lastScheduleKeys[ac.entity_id];
    delete state.roomState[ac.entity_id];
    delete state.copStats[ac.entity_id];
    state.presetNotified.delete(ac.entity_id);
    if (s.state !== 'off') {
      log(`[DECISION] ${ac.entity_id}: scheduled off (${target.time}), currently ${s.state} -> turn_off`);
      actions.turnOff.push(ac.entity_id);
    } else if (isHeartbeat) {
      log(`[OK] ${ac.entity_id}: scheduled off (${target.time}), already off`);
    }
    return;
  }

  const sensorError = ac.temp_sensor ? getSensorError(ac.temp_sensor) : null;
  const roomAlert = state.healthAlerts[`room_sensor:${ac.entity_id}`];
  const holdSensorBlip = Boolean(sensorError && roomAlert && (now - roomAlert.since) < OFFLINE_DEBOUNCE_MINUTES * MINUTE_MS);

  const targetTemp = Number.parseFloat(target.temp);
  const maxFan = target.max_fan || 'high';
  const prevRoomState = state.roomState[ac.entity_id];
  const prevMode = prevRoomState?.modeTag;
  const prevColdSnap = Boolean(prevRoomState?.coldSnapActive);
  const prevFanOverride = Boolean(prevRoomState?.fanOverride);
  const prevDefrostStartedAt = prevRoomState?.defrostStartedAt;
  const samePrevTarget = Boolean(prevRoomState && prevRoomState.targetTemp === targetTemp && prevRoomState.targetMode === target.mode);
  const currentTempAttr = Number.parseFloat(s.attributes.temperature);
  const canHoldBlip = holdSensorBlip && (samePrevTarget || (s.state === target.mode && !Number.isNaN(currentTempAttr)));
  const effectiveTemp = canHoldBlip
    ? (samePrevTarget ? prevRoomState.setpoint : currentTempAttr)
    : getEffectiveTemp(ac, targetTemp, target.mode, target.time, !sensorError);
  const effectiveFan = canHoldBlip
    ? (target.fan === 'auto' ? clampFan(prevRoomState?.fan || s.attributes.fan_mode || target.fan, maxFan) : target.fan)
    : getEffectiveFan(ac, target.fan, targetTemp, target.mode, !sensorError, maxFan);
  const rs = state.roomState[ac.entity_id];
  const base = getBaseSensorId(ac.entity_id);
  const hzVal = Number.parseFloat(state.states[base + '_compressor_frequency']?.state);
  const indoorCoilTemp = Number.parseFloat(state.states[base + '_indoor_coil_temperature']?.state);
  const outdoorCoilTemp = Number.parseFloat(state.states[base + '_outdoor_coil_temperature']?.state);
  const hzInfo = Number.isNaN(hzVal) ? '' : ` hz=${hzVal}`;
  const indoorCoilInfo = Number.isNaN(indoorCoilTemp) ? '' : ` indoorCoil=${indoorCoilTemp}°C`;
  const outdoorCoilInfo = Number.isNaN(outdoorCoilTemp) ? '' : ` outdoorCoil=${outdoorCoilTemp}°C`;
  const holdInfo = rs?.holdReason ? ` hold=${rs.holdReason}` : '';
  const highHzMins = rs?.coilHighHzSince ? Math.round((now - rs.coilHighHzSince) / MINUTE_MS) : 0;
  const highHzInfo = highHzMins > 0 ? ` highHz=${highHzMins}m` : '';
  const rampInfo = rs?.coldSnapActive ? ` ramp=${Math.round(rs.maxStepupHz)}Hz/${rs.overheatTemp}°C` : '';
  const fanOverrideInfo = rs?.fanOverride ? ' fanOverride' : '';
  const energyInfo = getEnergyInfo(ac.entity_id, now);
  const actionInfo = s.attributes.hvac_action ? ` action=${s.attributes.hvac_action}` : '';
  const sensorInfo = (rs
    ? `room=${rs.rawRoom}°C acTemp=${rs.rawInternal}°C mode=${rs.modeTag}${holdInfo}${highHzInfo}${rampInfo}${fanOverrideInfo}`
    : `acTemp=${s.attributes.current_temperature ?? '?'}°C`) + hzInfo + indoorCoilInfo + outdoorCoilInfo + actionInfo + energyInfo;
  if (target.mode === 'heat' && s.state === 'heat') {
    recordCopTick(ac, s, rs, hzVal, indoorCoilTemp, now, targetTemp, outdoorCoilTemp);
  }

  if (rs && prevMode && prevMode !== rs.modeTag) {
    const durationInfo = prevMode === 'defrost-hold' && prevDefrostStartedAt
      ? ` duration=${((now - prevDefrostStartedAt) / MINUTE_MS).toFixed(1)}m`
      : '';
    const triggerInfo = rs.modeTag === 'defrost-hold' && rs.defrostReason
      ? ` trigger=${rs.defrostReason}`
      : (rs.modeTag === 'coil-hold' && rs.coilHoldReason ? ` trigger=${rs.coilHoldReason}` : '');
    log(`[STATE] ${ac.entity_id}: mode ${prevMode} -> ${rs.modeTag}${durationInfo}${triggerInfo} (sched=${target.temp}°C, ${sensorInfo}, block ${target.time})`);
  }
  if (rs && samePrevTarget && prevColdSnap !== Boolean(rs.coldSnapActive)) {
    const gap = (targetTemp - rs.rawRoom).toFixed(2);
    const label = rs.coldSnapActive
      ? `ON (gap=${gap}°C -> maxHz=${Math.round(rs.maxStepupHz)} coilLimit=${rs.overheatTemp}°C`
      : `OFF (gap=${gap}°C -> normal ${CRUISE_MAX_STEPUP_HZ}Hz/${rs.overheatTemp}°C`;
    log(`[STATE] ${ac.entity_id}: cold-snap ramp ${label}, ${sensorInfo}, block ${target.time})`);
  }
  if (rs && samePrevTarget && prevFanOverride !== Boolean(rs.fanOverride)) {
    const gap = (targetTemp - rs.rawRoom).toFixed(2);
    const label = rs.fanOverride
      ? `ON (${maxFan} -> high, gap=${gap}°C`
      : `OFF (restored max_fan=${maxFan}, gap=${gap}°C`;
    log(`[STATE] ${ac.entity_id}: max_fan override ${label}, ${sensorInfo}, block ${target.time})`);
  }

  // Auto-clear any non-none preset (e.g. sleep/away/eco/boost) and Midea frost_protect switch
  const activePreset = s.attributes?.preset_mode && s.attributes.preset_mode !== 'none' ? s.attributes.preset_mode : null;
  const frostSwitchId = `${getBaseSwitchId(ac.entity_id)}_frost_protect`;
  const frostOn = target.mode === 'heat' && state.states[frostSwitchId]?.state === 'on';
  if (!activePreset) {
    state.presetNotified.delete(ac.entity_id);
  }
  if (activePreset || frostOn) {
    const dupPreset = Boolean(activePreset) && isDuplicateCmd('climate', 'set_preset_mode', [ac.entity_id], { preset_mode: 'none' });
    const dupFrost = frostOn && isDuplicateCmd('switch', 'turn_off', [frostSwitchId]);
    if ((activePreset && !dupPreset) || (frostOn && !dupFrost)) {
      log(`[WARN] ${ac.entity_id}: unexpected preset=${activePreset || 'none'}${frostOn ? ' + frost_protect=on' : ''} -> clearing`);
    }
    const notifyFlaps = Boolean(activePreset) && !state.presetNotified.has(ac.entity_id);
    if (notifyFlaps) {
      state.presetNotified.add(ac.entity_id);
    }
    actions.clearPreset.push({
      entity_id: ac.entity_id,
      preset: activePreset,
      frostSwitchId: frostOn ? frostSwitchId : null,
      notifyFlaps
    });
  }

  const targetLed = target.led !== false;
  const targetSwing = Boolean(target.swing);
  const desiredSwing = getTargetSwingMode(s, targetSwing);
  const swingMismatch = Boolean(desiredSwing && s.attributes.swing_mode !== desiredSwing);
  const scheduleKey = `${target.time}|${target.mode}|${target.temp}|${target.fan}|${maxFan}|${targetLed}|${targetSwing}`;

  // Turn AC on or switch mode immediately if it doesn't match the schedule
  if (s.state !== target.mode) {
    if (!isDuplicateCmd('climate', 'set_temperature', [ac.entity_id], { temperature: effectiveTemp, hvac_mode: target.mode })) {
      log(`[DECISION] ${ac.entity_id}: mode ${s.state} -> ${target.mode}, set=${effectiveTemp}°C (sched=${target.temp}°C, ${sensorInfo}), fan=${effectiveFan || 'unchanged'} (block ${target.time})`);
    }
    actions.temp.push({ entity_id: ac.entity_id, temp: effectiveTemp, mode: target.mode });
    if (effectiveFan) {
      actions.fan.push({ entity_id: ac.entity_id, fan: effectiveFan });
    }
    if (swingMismatch) {
      actions.swing.push({ entity_id: ac.entity_id, swing: desiredSwing });
    }
    actions.led.push({ entity_id: ac.entity_id, led: targetLed });
    state.lastScheduleKeys[ac.entity_id] = scheduleKey;
    actions.notify.push({ entity_id: ac.entity_id, target });
    return;
  }

  // Compare current temp, fan speed, and swing mode against target
  const currentTemp = Number.parseFloat(s.attributes.temperature);
  const fanMismatch = effectiveFan && s.attributes.fan_mode !== effectiveFan;
  const tempMismatch = currentTemp !== effectiveTemp;
  const scheduleChanged = scheduleKey !== state.lastScheduleKeys[ac.entity_id];
  state.lastScheduleKeys[ac.entity_id] = scheduleKey;

  if (scheduleChanged) {
    actions.led.push({ entity_id: ac.entity_id, led: targetLed });
  }

  if (!tempMismatch && !fanMismatch && !swingMismatch) {
    if (isHeartbeat) {
      log(`[OK] ${ac.entity_id}: ${s.state} ${currentTemp}°C fan=${s.attributes.fan_mode} (sched=${target.temp}°C, ${sensorInfo}, block ${target.time})`);
    }
    return;
  }

  if (tempMismatch) {
    if (!isDuplicateCmd('climate', 'set_temperature', [ac.entity_id], { temperature: effectiveTemp })) {
      const stepInfo = rs?.stepReason ? ` reason=${rs.stepReason}` : '';
      log(`[DECISION] ${ac.entity_id}: temp ${currentTemp}°C -> ${effectiveTemp}°C${stepInfo} (sched=${target.temp}°C, ${sensorInfo}, block ${target.time})`);
    }
    actions.temp.push({ entity_id: ac.entity_id, temp: effectiveTemp });
  }
  if (fanMismatch) {
    if (!state.pendingFanTimers[ac.entity_id] && !isDuplicateCmd('climate', 'set_fan_mode', [ac.entity_id], { fan_mode: effectiveFan })) {
      const fanReasonInfo = rs?.fanReason ? ` reason=${rs.fanReason}` : '';
      log(`[DECISION] ${ac.entity_id}: fan ${s.attributes.fan_mode} -> ${effectiveFan}${fanReasonInfo} (sched=${target.temp}°C, ${sensorInfo}, block ${target.time})`);
    }
    actions.fan.push({ entity_id: ac.entity_id, fan: effectiveFan });
  }
  if (swingMismatch) {
    if (!state.pendingSwingTimers[ac.entity_id] && !isDuplicateCmd('climate', 'set_swing_mode', [ac.entity_id], { swing_mode: desiredSwing })) {
      log(`[DECISION] ${ac.entity_id}: swing ${s.attributes.swing_mode} -> ${desiredSwing} (block ${target.time})`);
    }
    actions.swing.push({ entity_id: ac.entity_id, swing: desiredSwing });
  }
  if (scheduleChanged) {
    actions.notify.push({ entity_id: ac.entity_id, target });
  }
}

// Send all queued AC commands and notifications to Home Assistant
function dispatchActions(ws, actions, timeStr) {
  if (actions.turnOff.length > 0) {
    ensureSilent(ws, actions.turnOff);
    callService(ws, 'climate', 'turn_off', actions.turnOff);
    const names = actions.turnOff.map(id => state.states[id]?.attributes?.friendly_name || id).join(', ');
    callService(ws, 'notify', 'notify', null, {
      title: `🛑 Turning OFF ${names} (${timeStr})`,
      message: 'Reason: Scheduled off period'
    });
  }

  if (actions.clearPreset.length > 0) {
    ensureSilent(ws, actions.clearPreset.map(a => a.entity_id));
    for (const { entity_id, preset, frostSwitchId, notifyFlaps } of actions.clearPreset) {
      if (preset) {
        callService(ws, 'climate', 'set_preset_mode', [entity_id], { preset_mode: 'none' });
      }
      if (frostSwitchId) {
        callService(ws, 'switch', 'turn_off', [frostSwitchId]);
      }
      if (notifyFlaps) {
        const name = state.states[entity_id]?.attributes?.friendly_name || entity_id;
        callService(ws, 'notify', 'notify', null, {
          title: `⚠️ Action needed: ${name} flaps (${timeStr})`,
          message: `You need to use the remote to point the flaps back down. The AC glitched into "${preset}" preset (preset was auto-cleared).`
        });
      }
    }
  }

  const ledToSend = actions.led.filter(({ entity_id, led }) => {
    const ledState = state.states[`${getBaseSwitchId(entity_id)}_screen_display`]?.state;
    return Boolean(ledState && ledState !== (led ? 'on' : 'off'));
  });
  const allUpdateIds = [...new Set([
    ...actions.temp.map(a => a.entity_id),
    ...actions.fan.map(a => a.entity_id),
    ...actions.swing.map(a => a.entity_id),
    ...ledToSend.map(a => a.entity_id)
  ])];
  if (allUpdateIds.length > 0) {
    ensureSilent(ws, allUpdateIds);

    // Command 1: Temperature (include hvac_mode only when turning AC on or switching modes)
    for (const { entity_id, temp, mode } of actions.temp) {
      callService(ws, 'climate', 'set_temperature', [entity_id], mode ? { temperature: temp, hvac_mode: mode } : { temperature: temp });
    }

    // Command 2: Fan Speed (Staggered 3s only when temp was also sent; deduplicated per AC)
    const tempUpdateSet = new Set(actions.temp.map(a => a.entity_id));
    for (const { entity_id, fan } of actions.fan) {
      if (state.pendingFanTimers[entity_id]) {
        clearTimeout(state.pendingFanTimers[entity_id]);
        delete state.pendingFanTimers[entity_id];
      }
      const sendFan = () => {
        delete state.pendingFanTimers[entity_id];
        const s = state.states[entity_id];
        if (s && s.state !== 'off' && s.attributes?.fan_mode !== fan) {
          callService(ws, 'climate', 'set_fan_mode', [entity_id], { fan_mode: fan });
        }
      };
      if (tempUpdateSet.has(entity_id)) {
        state.pendingFanTimers[entity_id] = setTimeout(sendFan, 3000);
        state.pendingFanTimers[entity_id].unref();
      } else {
        sendFan();
      }
    }

    // Command 3: Swing Mode (staggered when temp/fan are also sent so Midea frames don't overwrite each other)
    const fanUpdateSet = new Set(actions.fan.map(a => a.entity_id));
    for (const { entity_id, swing } of actions.swing) {
      if (state.pendingSwingTimers[entity_id]) {
        clearTimeout(state.pendingSwingTimers[entity_id]);
        delete state.pendingSwingTimers[entity_id];
      }
      const sendSwing = () => {
        delete state.pendingSwingTimers[entity_id];
        const s = state.states[entity_id];
        if (s && s.state !== 'off' && s.attributes?.swing_mode !== swing) {
          callService(ws, 'climate', 'set_swing_mode', [entity_id], { swing_mode: swing });
        }
      };
      const delayMs = tempUpdateSet.has(entity_id)
        ? (fanUpdateSet.has(entity_id) ? 6000 : 3000)
        : (fanUpdateSet.has(entity_id) ? 3000 : 0);
      if (delayMs > 0) {
        state.pendingSwingTimers[entity_id] = setTimeout(sendSwing, delayMs);
        state.pendingSwingTimers[entity_id].unref();
      } else {
        sendSwing();
      }
    }

    // Command 4: Display LED (fire-once on schedule/mode transitions; never retried on ticks)
    for (const { entity_id, led } of ledToSend) {
      callService(ws, 'switch', led ? 'turn_on' : 'turn_off', [`${getBaseSwitchId(entity_id)}_screen_display`]);
    }

    // Notify on any schedule or mode transition (skipping silent dynamic temp tweaks)
    if (actions.notify.length > 0) {
      const summary = actions.notify
        .map(({ entity_id, target }) => {
          const name = state.states[entity_id]?.attributes?.friendly_name || entity_id;
          const maxFan = target.fan === 'auto' && target.max_fan && target.max_fan !== 'high' ? ` (max: ${target.max_fan})` : '';
          return `${name}: ${target.mode.toUpperCase()} ${target.temp}°C | Fan: ${target.fan}${maxFan}`;
        })
        .join(', ');
      callService(ws, 'notify', 'notify', null, {
        title: `🌡️ AC Schedule Enforced (${timeStr})`,
        message: summary
      });
    }
  }

  for (const alert of actions.healthAlerts) {
    const meta = HEALTH_SEVERITY[alert.severity] || HEALTH_SEVERITY.MEDIUM;
    callService(ws, 'notify', 'notify', null, {
      title: `${meta.emoji} (${timeStr}) [${alert.severity}] ${alert.title}`,
      message: alert.message,
      data: {
        tag: alert.tag,
        channel: meta.channel,
        importance: meta.importance,
        color: meta.color,
        notification_icon: alert.icon,
        ...(alert.actions?.length ? { actions: alert.actions } : {})
      }
    });
  }

  for (const tag of actions.clearHealthAlerts) {
    callService(ws, 'notify', 'notify', null, {
      message: 'clear_notification',
      data: { tag }
    });
  }
}

// Main check: verify master switch, presence, windows, and schedule, then send AC commands
export function evaluateLogic(ws) {
  if (state.config.master && state.states[state.config.master]?.state !== 'on') {
    log(`[SKIP] Master toggle (${state.config.master}) is ${state.states[state.config.master]?.state || 'missing'}`);
    return;
  }
  if (!state.config.schedule.length) {
    log('[SKIP] Schedule is empty');
    return;
  }

  const timeStr = getLocalTimeStr();
  const now = Date.now();
  const isHeartbeat = (now - lastHeartbeatAt) >= HEARTBEAT_MINUTES * MINUTE_MS;

  const shutdownStatus = handleShutdownIfNeeded(ws, timeStr, now, isHeartbeat);
  if (shutdownStatus.openWindow) {
    clearBackupPrompt(ws, true);
  } else {
    evaluateBackupHeater(ws, timeStr, now, shutdownStatus.isHome);
  }
  if (shutdownStatus.shutdown) {
    if (isHeartbeat) {
      lastHeartbeatAt = now;
    }
    return;
  }

  const actions = { turnOff: [], clearPreset: [], temp: [], fan: [], swing: [], led: [], notify: [], healthAlerts: [], clearHealthAlerts: [] };
  evaluateDataHealth(timeStr, now, actions);
  for (const ac of state.config.acs) {
    evaluateSingleAc(ac, timeStr, now, isHeartbeat, actions);
  }

  if (isHeartbeat) {
    lastHeartbeatAt = now;
  }
  dispatchActions(ws, actions, timeStr);
}

// Run evaluateLogic every 60 seconds and clean up old logs
function resetPeriodicTimer() {
  if (!token) {
    return;
  }
  if (periodicTimer) {
    clearInterval(periodicTimer);
  }
  periodicTimer = setInterval(() => {
    pruneOldLogs();
    if (ws && ws.readyState === WebSocket.OPEN) {
      evaluateLogic(ws);
    }
  }, MINUTE_MS);
}

// Connect to Home Assistant WebSocket, subscribe to state changes, and auto-reconnect
function connectWebSocket() {
  if (wsRetryCount === 0) {
    log('[WS] Attempting connection to Home Assistant...');
  }
  ws = new WebSocket('ws://supervisor/core/websocket');

  ws.on('open', () => {
    if (wsRetryCount > 0) {
      log(`[WS] Reconnected after ${wsRetryCount} failed attempt(s). Sending authentication token...`);
      wsRetryCount = 0;
    } else {
      log('[WS] Connected! Sending authentication token...');
    }
    ws.send(JSON.stringify({ type: 'auth', access_token: token }));
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
    }
  });

  ws.on('message', (data) => {
    const msg = JSON.parse(data);

    if (msg.type === 'auth_invalid') {
      log('[WS ERROR] Authentication failed! Check supervisor token permissions.');
    }

    if (msg.type === 'auth_ok') {
      log('[WS] Authenticated successfully. Fetching states and subscribing to events...');
      getConfigId = msgId++;
      ws.send(JSON.stringify({ id: getConfigId, type: 'get_config' }));

      getStatesId = msgId++;
      ws.send(JSON.stringify({ id: getStatesId, type: 'get_states' }));


      ws.send(JSON.stringify({ id: msgId++, type: 'subscribe_events', event_type: 'state_changed' }));
      ws.send(JSON.stringify({ id: msgId++, type: 'subscribe_events', event_type: 'mobile_app_notification_action' }));
    }

    if (msg.type === 'result') {
      if (msg.id === getConfigId && msg.result?.time_zone) {
        haTimeZone = msg.result.time_zone;
        log(`[WS] Home Assistant timezone: ${haTimeZone}`);
      }
      if (msg.id === getStatesId && Array.isArray(msg.result)) {
        state.states = {};
        for (const e of msg.result) {
          state.states[e.entity_id] = e;
        }
        log(`[WS] Loaded initial states for ${msg.result.length} entities.`);
        evaluateLogic(ws);
        resetPeriodicTimer();
      }
    }

    if (msg.type === 'event' && msg.event.event_type === 'mobile_app_notification_action') {
      handleNotificationAction(ws, msg.event.data?.action);
    }

    if (msg.type === 'event' && msg.event.event_type === 'state_changed') {
      const { entity_id: entityId, old_state: oldState, new_state: newState } = msg.event.data;
      if (newState) {
        state.states[entityId] = newState;
      } else {
        delete state.states[entityId];
      }

      if (relevantEntities.has(entityId)) {
        const diff = describeStateChange(entityId, oldState, newState);
        if (!diff) {
          return;
        }
        const ctx = entityId.startsWith('climate.') && oldState?.attributes?.hvac_action !== newState?.attributes?.hvac_action
          ? formatClimateContext(entityId, newState)
          : '';
        log(`[EVENT] ${entityId}: ${diff}${ctx}`);
        clearTimeout(evaluateTimeout);
        evaluateTimeout = setTimeout(() => {
          evaluateLogic(ws);
          resetPeriodicTimer();
        }, 2000);
      }
    }
  });

  ws.on('error', (err) => {
    if (wsRetryCount === 0) {
      log('[WS ERROR]', err.message);
    }
  });

  ws.on('close', (code) => {
    if (wsRetryCount === 0) {
      log(`[WS] Connection closed (${code}). Reconnecting every 5 seconds...`);
    }
    wsRetryCount++;
    ws = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWebSocket, 5000);
  });
}

// HTTP API: list all HA entities
app.get('/api/entities', (req, res) => res.json(Object.values(state.states).filter(Boolean)));

// HTTP API: get current config
app.get('/api/config', (req, res) => res.json(state.config));

// HTTP API: save new config, reset runtime state, and re-evaluate immediately
app.post('/api/config', (req, res) => {
  state.config = req.body;
  state.config.acs = state.config.acs.filter(ac => ac.entity_id);
  state.roomState = {};
  state.copStats = {};
  state.lastScheduleKeys = {};
  state.lastCmds = {};
  state.windowOpenSince = {};
  state.outdoorTrend = null;
  state.presetNotified.clear();
  state.healthAlerts = {};
  state.backupState = { coldSince: 0, promptType: null, promptAt: 0, promptTemp: null, declined: false };
  lastHeartbeatAt = 0;
  rebuildRelevantEntities();
  fs.writeFileSync(DATA_FILE, JSON.stringify(state.config, null, 2));
  log(`[API] Config saved (${state.config.acs.length} ACs, ${state.config.schedule.length} schedule blocks):`, JSON.stringify(state.config, null, 2));
  if (ws && ws.readyState === WebSocket.OPEN) {
    evaluateLogic(ws);
    resetPeriodicTimer();
  }
  res.json({ success: true });
});

// HTTP API: toggle an input_boolean entity (e.g. master or guest switch)
app.post('/api/toggleEntity', (req, res) => {
  const { entity_id } = req.body;
  if (!entity_id) {
    return res.status(400).json({ error: 'entity_id is required' });
  }
  callService(ws, 'input_boolean', 'toggle', [entity_id]);
  res.json({ success: true });
});

// HTTP API: list the last 7 daily log files
app.get('/api/logs', (req, res) => {
  const files = fs.existsSync(LOG_DIR)
    ? fs.readdirSync(LOG_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort().reverse().slice(0, 7)
    : [];
  res.json(files.map(file => ({
    file,
    sizeKB: (fs.statSync(path.join(LOG_DIR, file)).size / 1024).toFixed(1)
  })));
});

// HTTP API: serve a specific daily log file as plain text for Blob download
app.get('/api/logs/download', (req, res) => {
  const { file } = req.query;
  if (!file || !/^\d{4}-\d{2}-\d{2}\.log$/.test(file)) {
    return res.status(400).send('Bad file');
  }
  const fullPath = path.join(LOG_DIR, file);
  if (!fs.existsSync(fullPath)) {
    return res.status(404).send('Not found');
  }
  res.type('text/plain').sendFile(fullPath);
});

// Start server only when run directly (skipped when imported by tests)
const port = process.env.SUPERVISOR_INGRESS_PORT || 8099;

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      log(`[SYS] Shutting down on ${sig}`);
      process.exit(0);
    });
  }
  process.on('uncaughtException', (err) => {
    log(`[ERROR] Uncaught exception: ${err.stack || err.message}`);
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    log(`[ERROR] Unhandled rejection: ${reason instanceof Error ? (reason.stack || reason.message) : String(reason)}`);
    process.exit(1);
  });

  if (token) {
    pruneOldLogs();
    connectWebSocket();
    resetPeriodicTimer();
  } else {
    log('[DEV] No SUPERVISOR_TOKEN found — loading mock.json');
    const mock = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'mock.json'), 'utf8'));
    for (const e of mock.entities) {
      state.states[e.entity_id] = e;
    }
    state.config = mock.config;
    rebuildRelevantEntities();
  }

  app.listen(port, () => log(`[HTTP] Express Server listening on port ${port}`));
}
