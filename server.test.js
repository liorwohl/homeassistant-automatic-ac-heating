import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { describeStateChange, getEffectiveTemp, getEffectiveFan, getTargetBlock, getSensorError, getEnergyInfo, recordCopTick, updateOutdoorTrend, handleNotificationAction, saveAwayState, loadAwayState, evaluateLogic, state } from './server.js';

const AC_ID = 'climate.152832117696006_climate';
const AC2_ID = 'climate.153931629323181_climate';
const SENSOR_ID = 'sensor.temp_humid_livingroom_temprature';
const WINDOW_ID = 'binary_sensor.window_open_sensor_garage';
const HZ_ID = 'sensor.152832117696006_compressor_frequency';
const INDOOR_COIL_SENSOR_ID = 'sensor.152832117696006_indoor_coil_temperature';
const OUTDOOR_COIL_SENSOR_ID = 'sensor.152832117696006_outdoor_coil_temperature';
const OUTDOOR_ID = 'sensor.temp_humid_outside_temprature';

function resetState() {
  for (const timer of Object.values(state.pendingFanTimers)) {
    clearTimeout(timer);
  }
  state.pendingFanTimers = {};
  for (const timer of Object.values(state.pendingSwingTimers)) {
    clearTimeout(timer);
  }
  state.pendingSwingTimers = {};
  state.lastCmds = {};
  state.roomState = {};
  state.energyState = {};
  state.copStats = {};
  state.outdoorTrend = null;
  state.lastScheduleKeys = {};
  state.presetNotified = new Set();
  state.healthAlerts = {};
  state.windowOpenSince = {};
  state.awayDecision = null;
  state.lastAwayPromptAt = 0;
  state.backupState = { coldSince: 0, promptType: null, promptAt: 0, promptTemp: null, declined: false };
  state.config = {
    acs: [{ entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 3 }],
    windows: [WINDOW_ID],
    master: 'input_boolean.master',
    guest: '',
    zone: 'zone.home',
    outdoor_temp: '',
    backup_heater: '',
    schedule: [{ time: '05:00', ac: 'all', temp: 17, mode: 'heat', fan: 'auto' }]
  };
  state.states = {
    'input_boolean.master': { state: 'on' },
    'zone.home': { state: '1' },
    [WINDOW_ID]: { state: 'off', attributes: { friendly_name: 'Garage Window' } },
    [AC_ID]: {
      state: 'heat',
      attributes: {
        friendly_name: 'Livingroom AC',
        current_temperature: 19,
        temperature: 17,
        target_temp_step: 0.5,
        fan_mode: 'auto',
        hvac_action: 'heating'
      }
    },
    [SENSOR_ID]: {
      state: '16.3',
      last_reported: new Date().toISOString(),
      attributes: { friendly_name: 'Livingroom Temp' }
    },
    'sensor.152832117696006_total_energy_consumption': { state: '123.45' }
  };
}

describe('describeStateChange', () => {
  it('ignores attribute-only climate updates (e.g. internal temp poll)', () => {
    const oldState = { state: 'heat', attributes: { temperature: 17, fan_mode: 'auto', current_temperature: 19 } };
    const newState = { state: 'heat', attributes: { temperature: 17, fan_mode: 'auto', current_temperature: 19.5 } };
    assert.equal(describeStateChange(AC_ID, oldState, newState), null);
  });

  it('reports climate mode, temperature, fan_mode, preset_mode, and swing_mode changes without none->none noise', () => {
    const oldState = { state: 'heat', attributes: { temperature: 17, fan_mode: 'auto', preset_mode: 'none', swing_mode: 'off' } };
    const newState = { state: 'heat', attributes: { temperature: 18, fan_mode: 'high', preset_mode: 'away', swing_mode: 'vertical' } };
    assert.equal(describeStateChange(AC_ID, oldState, newState), 'temp 17->18, fan auto->high, preset none->away, swing off->vertical');

    const unavail = { state: 'unavailable', attributes: {} };
    assert.equal(describeStateChange(AC_ID, oldState, unavail), 'mode heat->unavailable, temp 17->none, fan auto->none, swing off->none');
  });

  it('reports climate hvac_action changes (heating/idle/defrosting) immediately', () => {
    const heating = { state: 'heat', attributes: { temperature: 21, fan_mode: 'medium', hvac_action: 'heating' } };
    const idle = { state: 'heat', attributes: { temperature: 21, fan_mode: 'medium', hvac_action: 'idle' } };
    assert.equal(describeStateChange(AC_ID, heating, idle), 'action heating->idle');
    assert.equal(describeStateChange(AC_ID, idle, heating), 'action idle->heating');
  });

  it('ignores unchanged non-climate states and reports actual changes', () => {
    assert.equal(describeStateChange(SENSOR_ID, { state: '16.5' }, { state: '16.5' }), null);
    assert.equal(describeStateChange(SENSOR_ID, { state: '16.5' }, { state: '16.4' }), '16.5->16.4');
  });
});

describe('getEffectiveTemp', () => {
  beforeEach(resetState);

  it('heats proportionally in cruise band when room is within 1.0°C below target', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 3 };
    const temp = getEffectiveTemp(ac, 17, 'heat', '05:00');
    assert.equal(temp, 19);
  });

  it('triggers fast-warmup override (30°C) immediately when room is >= 1.0°C below target', () => {
    state.states[SENSOR_ID].state = '16.0';
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 3 };
    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), 30);
  });

  it('auto-reads min_temp and max_temp from HA climate attributes and clamps unsafe defaults', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 3 };
    state.states[AC_ID].attributes.min_temp = 18;
    state.states[AC_ID].attributes.max_temp = 28;
    state.states[SENSOR_ID].state = '17.5';
    assert.equal(getEffectiveTemp(ac, 19, 'heat', '05:00'), 28);

    state.states[SENSOR_ID].state = '19.5';
    assert.equal(getEffectiveTemp(ac, 19, 'heat', '05:00'), 18);

    // Unsafe/rejected HA floors (7..16°C) and generic ceilings (35°C) clamp to safe AC bounds (17..30°C)
    state.roomState = {};
    state.states[AC_ID].attributes.min_temp = 16;
    state.states[AC_ID].attributes.max_temp = 35;
    state.states[SENSOR_ID].state = '16.0';
    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), 30);

    state.states[SENSOR_ID].state = '17.5';
    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), 17);
  });

  it('holds fast-warmup with 0.2°C hysteresis and hands back to cruise below 0.8°C error', () => {
    state.states[SENSOR_ID].state = '15.5';
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 3 };
    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), 30);

    // 0.9°C below target: stays in fast-warmup due to 0.2°C hysteresis
    state.states[SENSOR_ID].state = '16.1';
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), 30);

    // 0.7°C below target: drops out of fast-warmup into cruise band
    state.states[SENSOR_ID].state = '16.3';
    state.roomState[AC_ID].lastTick = Date.now() - 20 * 60000;
    const cruiseTemp = getEffectiveTemp(ac, 17, 'heat', '05:00');
    assert.ok(cruiseTemp < 30 && cruiseTemp >= 17);
  });

  it('idles/drops to 17°C once room reaches target + 0.3°C', () => {
    state.states[SENSOR_ID].state = '17.5';
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 3 };
    const temp = getEffectiveTemp(ac, 17, 'heat', '05:00');
    assert.equal(temp, 17);
  });

  it('holds setpoint and ignores cold acTemp when hvac_action is defrosting', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 3 };
    const initial = getEffectiveTemp(ac, 17, 'heat', '05:00');
    assert.equal(initial, 19);

    // Defrost starts: coil temp plunges to 9°C, setpoint and smoothed internal temp must hold
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[AC_ID].attributes.current_temperature = 9;
    state.states[AC_ID].attributes.hvac_action = 'defrosting';

    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), 19);
    assert.equal(state.roomState[AC_ID].modeTag, 'defrost-hold');
    assert.equal(state.roomState[AC_ID].internal, 19);
    const firstDefrostTs = state.roomState[AC_ID].defrostStartedAt;
    assert.ok(firstDefrostTs > 0);

    // Consecutive defrost tick preserves original defrostStartedAt
    state.roomState[AC_ID].defrostStartedAt = firstDefrostTs - 3 * 60000;
    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), 19);
    assert.equal(state.roomState[AC_ID].defrostStartedAt, firstDefrostTs - 3 * 60000);

    // Exits defrost -> clears defrostStartedAt
    state.states[AC_ID].attributes.current_temperature = 19;
    state.states[AC_ID].attributes.hvac_action = 'heating';
    getEffectiveTemp(ac, 17, 'heat', '05:00');
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
    assert.equal(state.roomState[AC_ID].defrostStartedAt, 0);
  });

  it('holds setpoint when acTemp plunges >=4°C while hvac_action still reports heating (unless indoor coil is hot >= target+14°C)', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 3 };
    state.states[AC_ID].attributes.current_temperature = 27;
    const initial = getEffectiveTemp(ac, 17, 'heat', '05:00');

    // Without indoor coil sensor: intake plunge to 15.5°C triggers defrost-hold
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 5 * 60000;
    state.states[AC_ID].attributes.current_temperature = 15.5;
    state.states[AC_ID].attributes.hvac_action = 'heating';

    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), initial);
    assert.equal(state.roomState[AC_ID].modeTag, 'defrost-hold');
    assert.equal(state.roomState[AC_ID].internal, 27);

    // With hot indoor coil (42°C >= 31°C): intake drop to 20°C (e.g. frozen sensor) must NOT trap defrost-hold
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.states[AC_ID].attributes.current_temperature = 20;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '42' };
    getEffectiveTemp(ac, 17, 'heat', '05:00');
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
  });

  it('holds setpoint when indoor coil drops >=8°C below target+14°C (clamped 28-36°C), and ignores normal fan-up cooling above that ceiling', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 3 };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '44' };
    const initial = getEffectiveTemp(ac, 17, 'heat', '05:00');

    // At target=17°C (ceiling 31°C): indoor coil cools by 8.5°C to 35.5°C on fan-up -> stays cruise
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '35.5' };
    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), initial);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
    assert.equal(state.roomState[AC_ID].indoorCoilTemp, 35.5);

    // Plunges by 8.5°C to 27°C (<31°C) while acTemp hasn't dropped yet -> triggers defrost-hold
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '27' };
    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), initial);
    assert.equal(state.roomState[AC_ID].modeTag, 'defrost-hold');
    assert.equal(state.roomState[AC_ID].indoorCoilTemp, 35.5);

    // At target=18.5°C (ceiling 32.5°C): pre-defrost drop 41.5°C -> 30°C enters defrost-hold instead of stepping setpoint up
    state.roomState = {};
    state.states[SENSOR_ID].state = '17.28';
    state.states[AC_ID].attributes.current_temperature = 25.5;
    state.states[HZ_ID] = { state: '45' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '41.5' };
    getEffectiveTemp(ac, 18.5, 'heat', '08:30');
    state.roomState[AC_ID].setpoint = 24;
    state.roomState[AC_ID].lastTick = Date.now() - 6 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[HZ_ID] = { state: '18' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '30' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 24);
    assert.equal(state.roomState[AC_ID].modeTag, 'defrost-hold');

    // Scales up with higher targets and clamps at 36°C max (target=24°C -> ceiling 36°C, not 38°C)
    state.roomState = {};
    state.states[SENSOR_ID].state = '23.5';
    state.states[AC_ID].attributes.current_temperature = 28;
    state.states[HZ_ID] = { state: '45' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '48' };
    const highTargetInit = getEffectiveTemp(ac, 24, 'heat', '08:30');
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '36.5' };
    assert.equal(getEffectiveTemp(ac, 24, 'heat', '08:30'), highTargetInit);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');

    state.roomState[AC_ID].indoorCoilTemp = 48;
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '35.5' };
    assert.equal(getEffectiveTemp(ac, 24, 'heat', '08:30'), highTargetInit);
    assert.equal(state.roomState[AC_ID].modeTag, 'defrost-hold');
  });

  it('blocks upward setpoint step on defrost-hold exit and starts a 5-minute cooldown', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.84';
    state.states[AC_ID].attributes.current_temperature = 27;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '45' };
    getEffectiveTemp(ac, 18.5, 'heat', '08:30');
    // Simulate coil-hold setpoint before defrost (internal=27.4, setpoint=26.5)
    state.roomState[AC_ID].setpoint = 26.5;
    state.roomState[AC_ID].internal = 27.4;

    // Enter defrost-hold on indoor coil plunge
    state.roomState[AC_ID].lastTick = Date.now() - 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '10' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'defrost-hold');

    // Exit defrost-hold at indoorCoil=33°C (>= 32.5°C ceiling) while acTemp is still 15°C: desired (27.08°C) > 26.5°C -> holds 26.5°C and resets lastChange
    state.roomState[AC_ID].lastTick = Date.now() - 60000;
    state.states[AC_ID].attributes.current_temperature = 15;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '33' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');

    // 1 minute later, acTemp recovers to 27°C -> still held by the 5-minute post-defrost cooldown
    state.roomState[AC_ID].lastTick = Date.now() - 60000;
    state.states[AC_ID].attributes.current_temperature = 27;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '38' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26.5);
  });

  it('ignores heat_offset in cool mode', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 2 };
    state.states[SENSOR_ID].state = '25.0';
    state.states[AC_ID].attributes.current_temperature = 24;
    const temp = getEffectiveTemp(ac, 24, 'cool', '12:00');
    assert.equal(temp, 22);
  });

  it('holds setpoint during rapid event bursts and steps max 0.5°C after 5 minutes', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: 0, temp_multiplier: 3 };
    const first = getEffectiveTemp(ac, 17, 'heat', '05:00');
    assert.equal(first, 21);

    // 1 minute later: internal temp rises to 23°C (below 8°C ceiling-pool hold), setpoint must hold at 21°C
    state.roomState[AC_ID].lastTick = Date.now() - 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 60000;
    state.states[AC_ID].attributes.current_temperature = 23;
    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), 21);

    // 5 minutes after initial change: allowed to step by at most 0.5°C
    state.roomState[AC_ID].lastTick = Date.now() - 4 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 5 * 60000;
    assert.equal(getEffectiveTemp(ac, 17, 'heat', '05:00'), 21.5);
  });

  it('resets smoothing and rate-limit when schedule block changes', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: 0, temp_multiplier: 2 };
    getEffectiveTemp(ac, 17, 'heat', '05:00');

    state.states[SENSOR_ID].state = '20.5';
    state.states[AC_ID].attributes.current_temperature = 20;
    const nextBlockTemp = getEffectiveTemp(ac, 21, 'heat', '09:30');
    assert.equal(nextBlockTemp, 21);
  });

  it('falls back to clamped targetTemp when room or internal sensor is invalid', () => {
    state.states[SENSOR_ID].state = 'unavailable';
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 3 };
    assert.equal(getEffectiveTemp(ac, 15, 'heat', '05:00'), 17);
    assert.equal(getEffectiveTemp(ac, 33, 'heat', '05:00'), 30);
  });

  it('falls back to clamped targetTemp on cold start when internal AC sensor reports an out-of-range glitch (e.g. 59°C)', () => {
    state.states[AC_ID].attributes.current_temperature = 59;
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 3 };
    assert.equal(getEffectiveTemp(ac, 17, 'heat', '09:30'), 17);
    assert.equal(state.roomState[AC_ID], undefined);
  });

  it('holds previous setpoint on transient out-of-range internal AC sensor glitch (e.g. 59°C) while already running', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.64';
    state.states[AC_ID].attributes.current_temperature = 25.5;
    const steady = getEffectiveTemp(ac, 18, 'heat', '23:00');
    assert.equal(steady, 24);

    // Midea LAN glitch sends internal=59°C -> holds 24°C instead of slamming down to 18°C
    state.states[AC_ID].attributes.current_temperature = 59;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '23:00'), 24);
    assert.equal(state.roomState[AC_ID].internal, 25.5);
  });

  it('wakes from coast during a sustained glitchy acTemp (59°C) once room drops below target - 0.2°C', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '18.4';
    state.states[AC_ID].attributes.current_temperature = 19.5;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 17);
    assert.equal(state.roomState[AC_ID].modeTag, 'coast');

    // acTemp glitches to 59°C while room is still warm (18.0°C) -> stays in coast at 17°C
    state.states[SENSOR_ID].state = '18.0';
    state.states[AC_ID].attributes.current_temperature = 59;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 17);
    assert.equal(state.roomState[AC_ID].modeTag, 'coast');

    // Room drops to 17.78°C (<= 17.8°C) while acTemp is STILL 59°C -> wakes into cruise using last valid acTemp (19.5°C)
    state.roomState[AC_ID].lastTick = Date.now() - 15 * 60000;
    state.states[SENSOR_ID].state = '17.78';
    const woke = getEffectiveTemp(ac, 18, 'heat', '07:10');
    assert.ok(woke >= 20, `expected wake setpoint >= 20°C, got ${woke}`);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
  });

  it('blocks fast-warmup on any fan speed when coil is saturated and pulls active fast-warmup down on saturation', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.8';
    state.states[AC_ID].attributes.current_temperature = 25;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '42' };
    const initial = getEffectiveTemp(ac, 18, 'heat', '07:30');

    // Still in cruise (0.5°C below target) while indoor coil hits 47°C -> holds initial setpoint in coil-hold
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[SENSOR_ID].state = '17.5';
    state.states[AC_ID].attributes.current_temperature = 27;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '47' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:30'), initial);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');

    // Room drops into fast-warmup range (>=1.0°C below target) while coil is still saturated -> stays in coil-hold (no 30°C blast)
    state.states[SENSOR_ID].state = '17.0';
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:30'), initial);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');

    // Cold-start fast-warmup (indoorCoil=21°C) starts at 30°C, then pulls down to intake temp (26.5°C) once indoor coil saturates at 47°C
    state.roomState = {};
    state.states[SENSOR_ID].state = '16.67';
    state.states[AC_ID].attributes.current_temperature = 20;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '21' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:30'), 30);
    assert.equal(state.roomState[AC_ID].modeTag, 'fast-warmup');

    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.states[AC_ID].attributes.current_temperature = 26.5;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '47' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:30'), 26.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');

    // Once indoor coil cools below coil-hold release (41.5°C) while room is still >=1.0°C cold -> exits to cruise, holds 26.5°C for 5m cooldown
    state.roomState[AC_ID].lastTick = Date.now() - 6 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 6 * 60000;
    state.states[HZ_ID] = { state: '45' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '41.5' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:30'), 26.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');

    // 5 minutes later while still running hard (45 Hz) -> steps via cruise (+0.5°C), not back to 30°C
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 5 * 60000;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:30'), 27);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
  });

  it('never triggers 30°C fast-warmup from active cruise (even on low-Hz pre-defrost ramp-down) and holds upward steps during 0 Hz hot-coil pauses', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.52';
    state.states[AC_ID].attributes.current_temperature = 26.5;
    state.states[HZ_ID] = { state: '55' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '44.5' };
    getEffectiveTemp(ac, 18.5, 'heat', '08:30');
    state.roomState[AC_ID].setpoint = 26;
    state.roomState[AC_ID].lastTick = Date.now() - 3 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;

    // Low-Hz ramp-down (20 Hz, indoorCoil=33.5°C) while room is -1.23°C below target -> stays in cruise (no 30°C blast)
    state.states[SENSOR_ID].state = '17.27';
    state.states[HZ_ID] = { state: '20' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '33.5' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');

    // Brief 0 Hz / idle pause with hot coil (indoorCoil=44.5°C) in cruise -> holds 26.5°C instead of stepping up before defrost
    state.roomState[AC_ID].lastTick = Date.now() - 6 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 6 * 60000;
    state.states[HZ_ID] = { state: '0' };
    state.states[AC_ID].attributes.hvac_action = 'idle';
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '44.5' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
  });

  it('blocks upward cruise setpoint steps when compressor is already >= 55 Hz while still allowing downward steps', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.6';
    state.states[AC_ID].attributes.current_temperature = 26.5;
    state.states[HZ_ID] = { state: '45' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '44.5' };
    getEffectiveTemp(ac, 18.5, 'heat', '08:30');
    state.roomState[AC_ID].setpoint = 26;
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;

    // Compressor at 55 Hz with indoorCoil=45°C (below 46.5°C coil-hold) -> holds 26°C instead of stepping up into 65-73 Hz
    state.states[HZ_ID] = { state: '55' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '45' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');

    // Drops below 55 Hz (45 Hz) -> allowed to step up to 26.5°C
    state.states[HZ_ID] = { state: '45' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26.5);

    // Still allows downward steps even at >= 55 Hz when room warms near target
    state.roomState[AC_ID].lastTick = Date.now() - 20 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[SENSOR_ID].state = '18.4';
    state.states[HZ_ID] = { state: '57' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26);
  });

  it('blocks upward cruise setpoint steps when outdoor coil < 1°C and room is within 1.2°C of target', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.6';
    state.states[AC_ID].attributes.current_temperature = 26.5;
    state.states[HZ_ID] = { state: '45' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '43' };
    state.states[OUTDOOR_COIL_SENSOR_ID] = { state: '1.0' };
    getEffectiveTemp(ac, 18.5, 'heat', '08:30');
    state.roomState[AC_ID].setpoint = 25.5;
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;

    // outdoorCoil=0.5°C (< 1°C) and room gap is 0.9°C (< 1.2°C) -> holds 25.5°C instead of pushing into frost
    state.states[OUTDOOR_COIL_SENSOR_ID] = { state: '0.5' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 25.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
    assert.equal(state.roomState[AC_ID].holdReason, 'frost');

    // Room cools to >= 1.2°C below target (17.3°C vs 18.5°C) while outdoor coil is still cold (-0.5°C) -> releases hold and steps up to 26°C
    state.states[SENSOR_ID].state = '17.3';
    state.states[OUTDOOR_COIL_SENSOR_ID] = { state: '-0.5' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26);

    // outdoor coil warms back to >= 1°C while room is within 1.2°C -> normal upward step allowed (26 -> 26.5°C)
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[SENSOR_ID].state = '17.6';
    state.states[OUTDOOR_COIL_SENSOR_ID] = { state: '1.0' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26.5);

    // Still allows downward steps even when outdoor coil < 1°C if room warms near target
    state.roomState[AC_ID].lastTick = Date.now() - 20 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[SENSOR_ID].state = '18.4';
    state.states[OUTDOOR_COIL_SENSOR_ID] = { state: '-0.5' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26);
  });

  it('slides Hz and coil-hold ceilings up smoothly when room drops >1.2°C below target while keeping the 52°C coil cap', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '16.8';
    state.states[AC_ID].attributes.current_temperature = 26.5;
    state.states[HZ_ID] = { state: '45' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '44' };
    getEffectiveTemp(ac, 18, 'heat', '08:30');
    state.roomState[AC_ID].setpoint = 26;
    state.roomState[AC_ID].modeTag = 'cruise';
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;

    // At 1.5°C below target (16.5°C vs 18°C): Hz ceiling slides to 55 + 0.3*20 = 61 Hz (blocks at 61, allows at 60)
    state.states[SENSOR_ID].state = '16.5';
    state.states[HZ_ID] = { state: '61' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 26);
    assert.equal(state.roomState[AC_ID].coldSnapActive, true);
    assert.equal(state.roomState[AC_ID].holdReason, 'hz(61)');
    state.states[HZ_ID] = { state: '60' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 26.5);
    assert.equal(state.roomState[AC_ID].holdReason, null);

    // At 2.2°C below target (15.8°C vs 18°C): coil-hold ceiling slides to 46 + 1.0*4 = 50°C (cruises at 49.5°C, holds at 50°C)
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[SENSOR_ID].state = '15.8';
    state.states[HZ_ID] = { state: '70' }; // ceiling is 55 + 1.0*20 = 75 Hz
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '49.5' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 27);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');

    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '50' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 27);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');

    // At 3.0°C below target (15.0°C vs 18°C): hardware cap stays at 52°C (not 46 + 1.8*4 = 53.2°C)
    state.roomState[AC_ID].modeTag = 'cruise';
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[SENSOR_ID].state = '15.0';
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '52' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 27);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');
  });

  it('actively steps setpoint down by 0.5°C every 5 minutes during coil-hold when indoor coil >= overheatTemp + 2°C', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.58';
    state.states[AC_ID].attributes.current_temperature = 29;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '47' };
    getEffectiveTemp(ac, 18, 'heat', '07:10');
    state.roomState[AC_ID].setpoint = 27;
    state.roomState[AC_ID].modeTag = 'coil-hold';
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;

    // indoorCoil=47.5°C (< 46 + 2 = 48°C) -> holds 27°C in coil-hold
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '47.5' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 27);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');

    // indoor coil hits 49.5°C (>= 48°C) -> steps down 27 -> 26.5°C while staying in coil-hold
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '49.5' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 26.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');

    // 2 minutes later, indoor coil still 49.5°C -> rate-limited, holds 26.5°C
    state.roomState[AC_ID].lastTick = Date.now() - 2 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 2 * 60000;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 26.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');

    // 5 minutes later, indoor coil still 49.5°C -> steps down again to 26.0°C
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 5 * 60000;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 26);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');
  });

  it('steps setpoint down by 0.5°C during coil-hold after 15m sustained >=55 Hz & indoorCoil >= overheatTemp (unless in cold snap >=1.2°C)', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2.5, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.65';
    state.states[AC_ID].attributes.current_temperature = 27;
    state.states[HZ_ID] = { state: '56' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '47' };
    getEffectiveTemp(ac, 18, 'heat', '07:10');
    state.roomState[AC_ID].setpoint = 25;
    state.roomState[AC_ID].modeTag = 'coil-hold';
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;

    // First tick at 56 Hz & 47°C (< 48°C severeOverheat) -> starts 15m timer, holds 25°C
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 25);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');
    assert.ok(state.roomState[AC_ID].coilHighHzSince > 0);

    // 10 minutes later: still holds 25°C
    state.roomState[AC_ID].coilHighHzSince = Date.now() - 10 * 60000;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 25);

    // 15 minutes sustained at 56 Hz & 47°C -> steps down 25 -> 24.5°C and resets timer
    state.roomState[AC_ID].coilHighHzSince = Date.now() - 15 * 60000;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 24.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');
    assert.equal(state.roomState[AC_ID].stepReason, 'coilHighHz(55Hz/15m)');
    assert.equal(state.roomState[AC_ID].coilHighHzSince, 0);

    // Drops to 45 Hz -> timer stays cleared and holds 24.5°C
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[HZ_ID] = { state: '45' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 24.5);
    assert.equal(state.roomState[AC_ID].coilHighHzSince, 0);

    // During a cold snap (room 1.3°C below target >= 1.2°C): does NOT step down on high Hz
    state.states[SENSOR_ID].state = '16.7';
    state.states[HZ_ID] = { state: '60' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '47' };
    state.roomState[AC_ID].coilHighHzSince = Date.now() - 20 * 60000;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 24.5);
    assert.equal(state.roomState[AC_ID].coilHighHzSince, 0);
  });

  it('scales coil overheat guard automatically with targetTemp (target + 28°C, capped at 52°C)', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 5 };
    // At target=21°C, overheat threshold is 49°C (not 46°C): indoorCoil=47°C must still cruise, indoorCoil=49°C triggers coil-hold
    state.states[SENSOR_ID].state = '20.8';
    state.states[AC_ID].attributes.current_temperature = 26;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '44' };
    const initial = getEffectiveTemp(ac, 21, 'heat', '07:30');

    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[SENSOR_ID].state = '20.5';
    state.states[AC_ID].attributes.current_temperature = 27;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '47' };
    assert.equal(getEffectiveTemp(ac, 21, 'heat', '07:30'), initial + 0.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');

    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '49' };
    assert.equal(getEffectiveTemp(ac, 21, 'heat', '07:30'), initial + 0.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');
  });

  it('falls back to ceiling_pool_delta for coil-hold when no indoor coil sensor is reported', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -2, temp_multiplier: 5, ceiling_pool_delta: 8 };
    state.states[SENSOR_ID].state = '17.8';
    state.states[AC_ID].attributes.current_temperature = 24;
    const initial = getEffectiveTemp(ac, 18, 'heat', '07:30');

    // Ceiling gap reaches 9°C (26.5 vs 17.5) -> holds setpoint instead of stepping up
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[SENSOR_ID].state = '17.5';
    state.states[AC_ID].attributes.current_temperature = 26.5;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:30'), initial);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');
  });

  it('jumps straight to running setpoint on coast exit without double-subtracting negative heat_offset', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '18.5';
    state.states[AC_ID].attributes.current_temperature = 20;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 17);
    assert.equal(state.roomState[AC_ID].modeTag, 'coast');

    // Room cools below target: seeds internal to 21 - (-3) = 24 and skips -3°C offset -> 21 + 0.6*5 = 24°C
    state.roomState[AC_ID].lastTick = Date.now() - 20 * 60000;
    state.states[SENSOR_ID].state = '17.4';
    state.states[AC_ID].attributes.current_temperature = 21;
    const woke = getEffectiveTemp(ac, 18, 'heat', '08:30');
    assert.equal(woke, 24);
    assert.equal(state.roomState[AC_ID].internal, 24);

    // 5 minutes later, compressor warms intake to 24.5°C -> holds steady at 24°C instead of dropping back down
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 5 * 60000;
    state.states[AC_ID].attributes.current_temperature = 24.5;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 24);
  });

  it('holds seeded internal temp and blocks downward steps for 10 minutes after coast exit while intake is still cold', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '18.4';
    state.states[AC_ID].attributes.current_temperature = 20;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 17);
    assert.equal(state.roomState[AC_ID].modeTag, 'coast');

    // Wakes from coast at room=17.77, acTemp=20 -> seeds internal=23.0, error=0.23, effMult=2.875 -> desired=20.66 -> 20.5°C
    state.roomState[AC_ID].lastTick = Date.now() - 15 * 60000;
    state.states[SENSOR_ID].state = '17.77';
    state.states[AC_ID].attributes.current_temperature = 20;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 20.5);
    assert.equal(state.roomState[AC_ID].internal, 23);

    // 5 minutes later, intake is still cold (dips briefly to 19°C < 23°C) -> must NOT pull internal down,
    // must NOT falsely trip defrost-hold, and must NOT step setpoint down to 20°C
    const fiveMinAgo = Date.now() - 5 * 60000;
    state.roomState[AC_ID].coastWokeAt = fiveMinAgo;
    state.roomState[AC_ID].lastTick = fiveMinAgo;
    state.roomState[AC_ID].lastChange = fiveMinAgo;
    state.states[AC_ID].attributes.current_temperature = 19;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 20.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
    assert.equal(state.roomState[AC_ID].internal, 23);

    // Room warms to 17.96 (still below target; diff=-0.39°C past 0.35°C deadband) at minute 6 -> holdWakeupDip still holds 20.5°C
    state.states[SENSOR_ID].state = '17.96';
    state.states[AC_ID].attributes.current_temperature = 22;
    state.roomState[AC_ID].lastTick = Date.now() - 60000;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 20.5);

    // After 10-minute wake-up window expires -> normal downward stepping resumes (20.5 -> 20.0°C)
    state.roomState[AC_ID].coastWokeAt = Date.now() - 11 * 60000;
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 5 * 60000;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), 20);
  });

  it('caps coast-wake internal seed at room + 7°C so stale warm acTemp does not over-boost setpoint', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '18.4';
    state.states[AC_ID].attributes.current_temperature = 24.5;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 17);
    assert.equal(state.roomState[AC_ID].modeTag, 'coast');

    // Wakes with stale warm acTemp=24.5°C (room=17.8°C): caps seed at 17.8+7=24.8°C (not 27.5°C) -> 22.5°C (not 25°C)
    state.roomState[AC_ID].lastTick = Date.now() - 30 * 60000;
    state.states[SENSOR_ID].state = '17.8';
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 22.5);
    assert.equal(state.roomState[AC_ID].internal, 24.8);
  });

  it('blocks upward step on coil-hold exit for 5 minutes (prevents pre-defrost ramp-down ratchet), then caps step to 0.5°C', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.6';
    state.states[AC_ID].attributes.current_temperature = 26;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '47' };
    const initial = getEffectiveTemp(ac, 18, 'heat', '08:30');
    state.roomState[AC_ID].modeTag = 'coil-hold';
    state.roomState[AC_ID].lastTick = Date.now() - 180 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 180 * 60000;

    // Ramp-down (23 Hz, indoorCoil=33°C): exits coil-hold to cruise but holds setpoint and starts 5-minute cooldown
    state.states[SENSOR_ID].state = '17.3';
    state.states[AC_ID].attributes.current_temperature = 28;
    state.states[HZ_ID] = { state: '23' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '33' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), initial);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');

    // 2 minutes later -> still held by the 5-minute cooldown
    state.roomState[AC_ID].lastTick = Date.now() - 2 * 60000;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '40' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), initial);

    // 5 minutes later (real cooldown, no defrost) -> steps by at most +0.5°C, not +2.5°C
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 5 * 60000;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '08:30'), initial + 0.5);
  });

  it('keeps coil-hold active during a brief 0 Hz pre-defrost pause instead of stepping setpoint up', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.88';
    state.states[AC_ID].attributes.current_temperature = 27.5;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '47' };
    getEffectiveTemp(ac, 18.5, 'heat', '08:30');
    state.roomState[AC_ID].setpoint = 26.5;
    state.roomState[AC_ID].modeTag = 'coil-hold';
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;

    // Compressor pauses to 0 Hz / idle before defrost and indoor coil dips to 40.5°C (<42°C) -> stays in coil-hold at 26.5°C
    state.states[HZ_ID] = { state: '0' };
    state.states[AC_ID].attributes.hvac_action = 'idle';
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '40.5' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');

    // 2 seconds later, still idle -> still holds 26.5°C in coil-hold (no double-step)
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');
  });

  it('preserves coil-hold across schedule blocks when targetTemp and targetMode do not change', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.8';
    state.states[AC_ID].attributes.current_temperature = 26;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '47' };
    const initial = getEffectiveTemp(ac, 18.5, 'heat', '08:30');

    // 23:00 block starts with same 18.5°C target (only max_fan changes to medium) -> must stay in coil-hold
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[SENSOR_ID].state = '17.6';
    state.states[AC_ID].attributes.current_temperature = 28.5;
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '23:00'), initial);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');
  });

  it('tapers temp_multiplier smoothly when room is within 0.4°C below target', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    // 0.2°C below target (18.3 vs 18.5): taper halves 5x -> 2.5x (+0.5°C instead of +1.0°C)
    // internal=31.5, offset=-3, error=0.2, effectiveMult=2.5 => 31.5 - 3 + 0.5 = 29.0 (vs 30 without taper)
    state.states[SENSOR_ID].state = '18.3';
    state.states[AC_ID].attributes.current_temperature = 31.5;
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '11:40'), 29);
  });

  it('clamps near-target taper to 0x instead of snapping back to full multiplier when rawRoom reaches target', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '18.28';
    state.states[AC_ID].attributes.current_temperature = 25.5;
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '19:30'), 23);

    // 5 minutes later, rawRoom crosses target (18.52 >= 18.5) while smoothed room still lags below target (18.34):
    // must clamp multiplier to 0x and step down to 22.5°C instead of snapping to 5x and stepping up to 23.5°C
    state.roomState[AC_ID].lastTick = Date.now() - 5 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 5 * 60000;
    state.states[SENSOR_ID].state = '18.52';
    state.states[AC_ID].attributes.current_temperature = 26.0;
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '19:30'), 22.5);
  });

  it('holds minTemp when idle and room is already at or above target (prevents 17 <-> 17.5 chatter)', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '18.01';
    state.states[AC_ID].attributes.current_temperature = 20.5;
    state.states[AC_ID].attributes.hvac_action = 'idle';
    state.states[HZ_ID] = { state: '0' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 17);
    assert.equal(state.roomState[AC_ID].modeTag, 'coast');
  });

  it('coasts at target (0.0°C) when outdoor temp is rising, holds coast until 0.2°C below target, and keeps +0.3°C buffer when not rising', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.config.outdoor_temp = OUTDOOR_ID;
    state.states[SENSOR_ID].state = '18.01';
    state.states[AC_ID].attributes.current_temperature = 25.5;
    state.states[HZ_ID] = { state: '26' };

    // Initial flat outdoor temp -> stays in cruise (needs target + 0.3°C to coast)
    state.states[OUTDOOR_ID] = { state: '4.4' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 22.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');

    // Outdoor temp rises by >= 0.5°C -> coasts immediately at target (18.01 >= 18.0)
    state.states[OUTDOOR_ID] = { state: '4.9' };
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 17);
    assert.equal(state.roomState[AC_ID].modeTag, 'coast');

    // Slight dip below target (-0.14°C) stays in coast due to 0.2°C exit hysteresis
    state.states[SENSOR_ID].state = '17.86';
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '07:10'), 17);
    assert.equal(state.roomState[AC_ID].modeTag, 'coast');

    // Drops >= 0.2°C below target (17.80) -> exits coast back into cruise
    state.states[SENSOR_ID].state = '17.80';
    getEffectiveTemp(ac, 18, 'heat', '07:10');
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');

    // Outdoor temp drops by >= 0.5°C -> +0.3°C buffer active again, so 18.01 stays in cruise
    state.states[OUTDOOR_ID] = { state: '4.4' };
    state.states[SENSOR_ID].state = '18.01';
    getEffectiveTemp(ac, 18, 'heat', '07:10');
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
  });

  it('rate-limits both upward and downward steps while idle in cruise (no 2-second double-step)', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '18.55';
    state.states[AC_ID].attributes.current_temperature = 24.5;
    state.states[HZ_ID] = { state: '0' };
    state.states[AC_ID].attributes.hvac_action = 'idle';
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 17);

    // Exits coast when room drops >= 0.2°C below target: jumps up directly
    state.roomState[AC_ID].lastTick = Date.now() - 4 * 60000;
    state.states[SENSOR_ID].state = '18.25';
    state.states[AC_ID].attributes.current_temperature = 23.5;
    const woke = getEffectiveTemp(ac, 18.5, 'heat', '08:30');
    assert.ok(woke > 17);

    // 2 minutes later, still idle while acTemp cools -> must NOT bypass 5-min rate limit to step down
    state.roomState[AC_ID].lastTick = Date.now() - 2 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 2 * 60000;
    state.states[AC_ID].attributes.current_temperature = 21.0;
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), woke);

    // Still within 5-min rate limit while idle and room drops further -> must NOT bypass rate limit to double-step up
    state.states[SENSOR_ID].state = '17.85';
    state.states[AC_ID].attributes.current_temperature = 27.5;
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), woke);
  });

  it('applies a 0.35°C deadband in cruise so small desired drifts do not ping-pong the setpoint', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.71';
    state.states[AC_ID].attributes.current_temperature = 24.0;
    // error=0.29 (<0.4 taper) -> effMult=5*(0.29/0.4)=3.625 -> desired = 24.0 - 3 + 0.29*3.625 = 22.05 -> 22.0°C
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '23:00'), 22);

    // 10 minutes later, acTemp nudges to 24.5 (gap 6.79°C < 8°C coil-hold) -> smoothed internal=24.25 -> desired=22.30 (+0.30°C < 0.35°C deadband) -> holds 22.0°C
    state.roomState[AC_ID].lastTick = Date.now() - 10 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 10 * 60000;
    state.states[AC_ID].attributes.current_temperature = 24.5;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '23:00'), 22);

    // 20 minutes later, acTemp stays at 24.5 -> smoothed internal=24.5 -> desired=22.55 (+0.55°C >= 0.35°C) -> steps to 22.5°C
    state.roomState[AC_ID].lastTick = Date.now() - 20 * 60000;
    state.roomState[AC_ID].lastChange = Date.now() - 20 * 60000;
    assert.equal(getEffectiveTemp(ac, 18, 'heat', '23:00'), 22.5);
  });

  it('rate-limits from current AC setpoint on restart and applies coil-hold when already saturated', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '17.72';
    state.states[AC_ID].attributes.current_temperature = 28;
    state.states[AC_ID].attributes.temperature = 26;

    // Restart while coil is already saturated (indoorCoil=47°C >= 46°C): holds 26°C in coil-hold instead of jumping to 29°C
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '47' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26);
    assert.equal(state.roomState[AC_ID].modeTag, 'coil-hold');

    // Restart while coil is NOT saturated (indoorCoil=42°C): steps max +0.5°C from 26°C -> 26.5°C (not 29°C)
    state.roomState = {};
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '42' };
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 26.5);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
  });

  it('resumes coast across restarts when AC is already idle at min_temp inside the coast deadband', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 };
    state.states[SENSOR_ID].state = '18.34';
    state.states[AC_ID].attributes.current_temperature = 20.5;
    state.states[AC_ID].attributes.temperature = 17;
    state.states[AC_ID].attributes.hvac_action = 'idle';
    state.states[HZ_ID] = { state: '0' };

    // Fresh boot (no prev roomState): 18.34 > 18.5 - 0.2 -> stays in coast at 17°C instead of waking to 18°C
    assert.equal(getEffectiveTemp(ac, 18.5, 'heat', '08:30'), 17);
    assert.equal(state.roomState[AC_ID].modeTag, 'coast');

    // Fresh boot when room already dropped to coast exit (18.25 <= 18.3): wakes cleanly into cruise with coastWokeAt set
    state.roomState = {};
    state.states[SENSOR_ID].state = '18.25';
    const woke = getEffectiveTemp(ac, 18.5, 'heat', '08:30');
    assert.ok(woke > 17);
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
    assert.ok(state.roomState[AC_ID].coastWokeAt > 0);
  });
});

describe('updateOutdoorTrend', () => {
  beforeEach(resetState);

  it('tracks rising and falling trends with a 0.5°C deadband regardless of sensor speed', () => {
    state.config.outdoor_temp = OUTDOOR_ID;

    state.states[OUTDOOR_ID] = { state: '4.4' };
    assert.equal(updateOutdoorTrend(), 'flat');

    // Small +0.4°C wiggle stays flat
    state.states[OUTDOOR_ID] = { state: '4.8' };
    assert.equal(updateOutdoorTrend(), 'flat');

    // +0.5°C total rise flips to up
    state.states[OUTDOOR_ID] = { state: '4.9' };
    assert.equal(updateOutdoorTrend(), 'up');

    // Continues climbing in small steps (updates peak anchor)
    state.states[OUTDOOR_ID] = { state: '5.1' };
    assert.equal(updateOutdoorTrend(), 'up');

    // Small -0.4°C dip from peak stays up
    state.states[OUTDOOR_ID] = { state: '4.7' };
    assert.equal(updateOutdoorTrend(), 'up');

    // -0.5°C drop from 5.1 peak flips to down
    state.states[OUTDOOR_ID] = { state: '4.6' };
    assert.equal(updateOutdoorTrend(), 'down');
  });
});

describe('getEffectiveFan', () => {
  beforeEach(resetState);

  it('passes through non-auto fan speeds and skips when no external sensor is active', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID };
    assert.equal(getEffectiveFan(ac, 'quiet', 17, 'heat'), 'quiet');
    assert.equal(getEffectiveFan(ac, 'auto', 17, 'heat', false), 'auto');
    assert.equal(getEffectiveFan({ entity_id: AC_ID, temp_sensor: '' }, 'auto', 17, 'heat'), 'auto');
  });

  it('picks high/medium/low from room temp delta with hysteresis and 5-minute hold', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID };

    // 1.0°C below target -> high
    state.states[SENSOR_ID].state = '16.0';
    getEffectiveTemp(ac, 17, 'heat', '05:00');
    assert.equal(getEffectiveFan(ac, 'auto', 17, 'heat'), 'high');

    // 0.9°C below target -> stays high due to 0.2°C hysteresis
    state.states[SENSOR_ID].state = '16.1';
    getEffectiveTemp(ac, 17, 'heat', '05:00');
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    assert.equal(getEffectiveFan(ac, 'auto', 17, 'heat'), 'high');

    // 0.5°C below target -> drops to medium after hold expires
    state.states[SENSOR_ID].state = '16.5';
    getEffectiveTemp(ac, 17, 'heat', '05:00');
    assert.equal(getEffectiveFan(ac, 'auto', 17, 'heat'), 'medium');

    // 0.2°C below target -> stays medium due to 0.2°C hysteresis
    state.states[SENSOR_ID].state = '16.8';
    getEffectiveTemp(ac, 17, 'heat', '05:00');
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    assert.equal(getEffectiveFan(ac, 'auto', 17, 'heat'), 'medium');

    // At target -> drops to low after hold expires
    state.states[SENSOR_ID].state = '17.0';
    getEffectiveTemp(ac, 17, 'heat', '05:00');
    assert.equal(getEffectiveFan(ac, 'auto', 17, 'heat'), 'low');
  });

  it('drives fan speed from compressor frequency with hysteresis and 5-minute hold', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID };
    state.states[SENSOR_ID].state = '17.0';
    getEffectiveTemp(ac, 17, 'heat', '05:00');

    // 37 Hz -> high (default 37 Hz)
    state.states[HZ_ID] = { state: '37' };
    assert.equal(getEffectiveFan(ac, 'auto', 17, 'heat'), 'high');

    // Drops to 26 Hz within 1 minute -> 5-minute hold keeps it on high
    state.states[HZ_ID] = { state: '26' };
    assert.equal(getEffectiveFan(ac, 'auto', 17, 'heat'), 'high');

    // After 5 minutes: 30 Hz stays high due to hysteresis (>=27 Hz)
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    state.states[HZ_ID] = { state: '30' };
    assert.equal(getEffectiveFan(ac, 'auto', 17, 'heat'), 'high');

    // 26 Hz (<27 Hz) -> drops to medium
    state.states[HZ_ID] = { state: '26' };
    assert.equal(getEffectiveFan(ac, 'auto', 17, 'heat'), 'medium');

    // 0 Hz -> bypasses hold and drops immediately to low
    state.states[HZ_ID] = { state: '0' };
    assert.equal(getEffectiveFan(ac, 'auto', 17, 'heat'), 'low');
  });

  it('forces high fan on ceiling heat pooling (>=8°C gap), holds until <5°C (3°C hysteresis), and respects maxFan cap', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID };
    state.states[SENSOR_ID].state = '18.0';
    state.states[AC_ID].attributes.current_temperature = 26.5;
    getEffectiveTemp(ac, 18.5, 'heat', '05:00');

    // 8.5°C ceiling gap -> high when uncapped
    assert.equal(getEffectiveFan(ac, 'auto', 18.5, 'heat', true, 'high'), 'high');

    // Intake cools 3°C to 23.5°C (5.5°C gap >= 5°C ceilingOff) -> stays high after hold expires
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    state.roomState[AC_ID].rawInternal = 23.5;
    assert.equal(getEffectiveFan(ac, 'auto', 18.5, 'heat', true, 'high'), 'high');

    // Intake cools to 22.5°C (4.5°C gap < 5°C ceilingOff) -> releases back to medium
    state.roomState[AC_ID].rawInternal = 22.5;
    assert.equal(getEffectiveFan(ac, 'auto', 18.5, 'heat', true, 'high'), 'medium');

    // Gap returns to 8.5°C: capped at medium -> returns medium, capped at low -> returns low
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    state.roomState[AC_ID].rawInternal = 26.5;
    assert.equal(getEffectiveFan(ac, 'auto', 18.5, 'heat', true, 'medium'), 'medium');

    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    assert.equal(getEffectiveFan(ac, 'auto', 18.5, 'heat', true, 'low'), 'low');

    // Hz-triggered high with normal 5.5°C gap (<8°C) must NOT latch on ceiling-pool hysteresis once Hz drops to 26 Hz
    state.roomState = {};
    state.states[SENSOR_ID].state = '17.8';
    state.states[AC_ID].attributes.current_temperature = 23.3;
    state.states[HZ_ID] = { state: '45' };
    getEffectiveTemp(ac, 18, 'heat', '07:10');
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat', true, 'high'), 'high');
    assert.equal(state.roomState[AC_ID].ceilingHighActive, false);

    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    state.states[HZ_ID] = { state: '26' };
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat', true, 'high'), 'medium');
  });

  it('supports per-AC UI overrides and ignores missing hz/indoor-coil sensors', () => {
    const ac = {
      entity_id: AC_ID,
      temp_sensor: SENSOR_ID,
      ceiling_pool_delta: 6,
      fan_high_hz: 50
    };
    state.states[SENSOR_ID].state = '18.0';
    state.states[AC_ID].attributes.current_temperature = 24.0;
    getEffectiveTemp(ac, 18.5, 'heat', '05:00');
    assert.equal(getEffectiveFan(ac, 'auto', 18.5, 'heat', true, 'high'), 'high');
  });

  it('works in cool mode based on room temp above target', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID };
    state.states[SENSOR_ID].state = '25.0';
    getEffectiveTemp(ac, 24, 'cool', '12:00');
    assert.equal(getEffectiveFan(ac, 'auto', 24, 'cool'), 'high');

    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    state.states[SENSOR_ID].state = '24.4';
    getEffectiveTemp(ac, 24, 'cool', '12:00');
    assert.equal(getEffectiveFan(ac, 'auto', 24, 'cool'), 'medium');
  });

  it('holds active cruise fan during brief 0 Hz pauses while room is still below target, and drops to low once at target', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID };
    state.states[SENSOR_ID].state = '17.9';
    state.states[AC_ID].attributes.current_temperature = 26;
    state.states[HZ_ID] = { state: '26' };
    getEffectiveTemp(ac, 18, 'heat', '08:30');
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat', true, 'high'), 'high');

    // Compressor pauses at 0 Hz / idle while room is 0.1°C below target (demand < 0.3°C) -> holds high fan after hold expires
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    state.states[HZ_ID] = { state: '0' };
    state.states[AC_ID].attributes.hvac_action = 'idle';
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat', true, 'high'), 'high');

    // Still respects maxFan cap during pause (e.g. 23:00 block caps to medium)
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat', true, 'medium'), 'medium');

    // Once room reaches target while idle -> drops immediately to low
    state.states[SENSOR_ID].state = '18.0';
    getEffectiveTemp(ac, 18, 'heat', '08:30');
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat', true, 'high'), 'low');
  });

  it('ignores brief >=37 Hz compressor startup surge for 2 minutes after waking from 0 Hz', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID };
    state.states[SENSOR_ID].state = '18.25';
    state.states[AC_ID].attributes.current_temperature = 22;
    state.states[AC_ID].attributes.hvac_action = 'idle';
    state.states[HZ_ID] = { state: '0' };
    getEffectiveTemp(ac, 18.5, 'heat', '08:30');
    assert.equal(getEffectiveFan(ac, 'auto', 18.5, 'heat'), 'low');

    // 1 minute later: compressor starts with brief 48 Hz surge -> steps to medium, not high
    state.roomState[AC_ID].lastZeroHzAt = Date.now() - 60000;
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    state.states[AC_ID].attributes.hvac_action = 'heating';
    state.states[HZ_ID] = { state: '48' };
    assert.equal(getEffectiveFan(ac, 'auto', 18.5, 'heat'), 'medium');

    // After 2+ minutes sustained >=37 Hz and hold expires -> steps to high
    state.roomState[AC_ID].lastZeroHzAt = Date.now() - 3 * 60000;
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    assert.equal(getEffectiveFan(ac, 'auto', 18.5, 'heat'), 'high');

    // Post-defrost 0 Hz pause updates lastZeroHzAt during defrost-hold so a 57 Hz exit spike within 2m stays on medium
    state.roomState = {};
    state.states[SENSOR_ID].state = '17.8';
    state.states[AC_ID].attributes.current_temperature = 23;
    state.states[AC_ID].attributes.hvac_action = 'heating';
    state.states[HZ_ID] = { state: '26' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '35' };
    getEffectiveTemp(ac, 18, 'heat', '07:10');
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat'), 'medium');

    // Enters defrost-hold and hits 0 Hz / idle mid-defrost
    state.roomState[AC_ID].lastZeroHzAt = 0;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '4' };
    state.states[HZ_ID] = { state: '0' };
    state.states[AC_ID].attributes.hvac_action = 'idle';
    getEffectiveTemp(ac, 18, 'heat', '07:10');
    assert.equal(state.roomState[AC_ID].modeTag, 'defrost-hold');
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat'), 'medium');
    assert.ok(state.roomState[AC_ID].lastZeroHzAt > 0);

    // Exits defrost-hold 1 minute later with brief 57 Hz spike -> stays on medium (startup-surge guard active)
    state.roomState[AC_ID].lastZeroHzAt = Date.now() - 60000;
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '38' };
    state.states[AC_ID].attributes.hvac_action = 'heating';
    state.states[HZ_ID] = { state: '57' };
    getEffectiveTemp(ac, 18, 'heat', '07:10');
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise');
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat'), 'medium');
  });

  it('overrides maxFan cap to high in heat mode when room drops >=2.5°C below target (with 0.2°C hysteresis)', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID };
    state.states[SENSOR_ID].state = '15.6';
    getEffectiveTemp(ac, 18, 'heat', '23:00');
    state.roomState[AC_ID].modeTag = 'cruise';

    // 2.4°C below target (<2.5°C) -> still respects maxFan=medium
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat', true, 'medium'), 'medium');

    // Drops to 2.5°C below target (15.5°C vs 18°C) -> overrides maxFan cap to high
    state.states[SENSOR_ID].state = '15.5';
    state.roomState[AC_ID].rawRoom = 15.5;
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat', true, 'medium'), 'high');
    assert.equal(state.roomState[AC_ID].fanOverride, true);
    assert.match(state.roomState[AC_ID].fanReason, /override/);

    // Warms slightly to 2.35°C below target (15.65°C >= 2.3°C hysteresis) -> holds high (including through defrost-hold)
    state.states[SENSOR_ID].state = '15.65';
    state.roomState[AC_ID].rawRoom = 15.65;
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat', true, 'medium'), 'high');
    state.roomState[AC_ID].modeTag = 'defrost-hold';
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat', true, 'medium'), 'high');

    // Warms to 2.2°C below target (15.8°C < 2.3°C) -> restores maxFan=medium cap
    state.roomState[AC_ID].modeTag = 'cruise';
    state.states[SENSOR_ID].state = '15.8';
    state.roomState[AC_ID].rawRoom = 15.8;
    state.roomState[AC_ID].fanChangedAt = Date.now() - 6 * 60000;
    assert.equal(getEffectiveFan(ac, 'auto', 18, 'heat', true, 'medium'), 'medium');

    // Cool mode never overrides maxFan cap
    state.roomState = {};
    state.states[SENSOR_ID].state = '27.0';
    getEffectiveTemp(ac, 24, 'cool', '12:00');
    assert.equal(getEffectiveFan(ac, 'auto', 24, 'cool', true, 'medium'), 'medium');
  });
});

describe('getEnergyInfo', () => {
  beforeEach(resetState);

  it('uses direct power sensor when it reports > 0W', () => {
    state.states['sensor.152832117696006_real_time_power'] = { state: '640.4' };
    assert.equal(getEnergyInfo(AC_ID, Date.now()), ' kwh=123.45 (640W)');
  });

  it('ignores stuck-at-0 direct power sensor and falls back to kWh delta', () => {
    state.states['sensor.152832117696006_real_time_power'] = { state: '0' };
    const t0 = Date.now();
    getEnergyInfo(AC_ID, t0);
    state.states['sensor.152832117696006_total_energy_consumption'].state = '123.65';
    assert.equal(getEnergyInfo(AC_ID, t0 + 15 * 60000), ' kwh=123.65 (~800W)');
  });

  it('clears stale (~W) estimate when AC is idle or compressor is at 0 Hz', () => {
    const t0 = Date.now();
    getEnergyInfo(AC_ID, t0);
    state.states['sensor.152832117696006_total_energy_consumption'].state = '123.65';
    assert.equal(getEnergyInfo(AC_ID, t0 + 15 * 60000), ' kwh=123.65 (~800W)');

    state.states[AC_ID].attributes.hvac_action = 'idle';
    assert.equal(getEnergyInfo(AC_ID, t0 + 20 * 60000), ' kwh=123.65');
    assert.equal(state.energyState[AC_ID].avgW, null);
  });

  it('clears stale (~W) estimate when kWh stays frozen for >= 20 minutes while heating', () => {
    const t0 = Date.now();
    getEnergyInfo(AC_ID, t0);
    state.states['sensor.152832117696006_total_energy_consumption'].state = '123.65';
    assert.equal(getEnergyInfo(AC_ID, t0 + 15 * 60000), ' kwh=123.65 (~800W)');

    // 20 minutes later with unchanged kWh while still heating -> drops stale (~800W)
    assert.equal(getEnergyInfo(AC_ID, t0 + 35 * 60000), ' kwh=123.65');
    assert.equal(state.energyState[AC_ID].avgW, null);
  });
});

describe('recordCopTick', () => {
  beforeEach(resetState);

  it('tracks cruise short-cycles, run/idle/defrost time, Hz/indoor-coil peaks, ceiling gap, and resets after 60m', () => {
    const ac = { entity_id: AC_ID, temp_sensor: SENSOR_ID };
    const s = state.states[AC_ID];
    const t0 = Date.now();
    const rsCruise = { rawRoom: 17.8, rawInternal: 24.5, modeTag: 'cruise' };

    // Init bucket at t0 (heating)
    recordCopTick(ac, s, rsCruise, 37, 41, t0, 18);
    assert.equal(state.copStats[AC_ID].cycles, 0);

    // +3m heating at 56 Hz, indoorCoil=44°C, outdoorCoil=-1.5°C with frost hold and cold-snap ramp
    recordCopTick(ac, s, { ...rsCruise, holdReason: 'frost', coldSnapActive: true }, 56, 44, t0 + 3 * 60000, 18, -1.5);
    assert.equal(state.copStats[AC_ID].hzMax, 56);
    assert.equal(state.copStats[AC_ID].indoorCoilMax, 44);
    assert.equal(state.copStats[AC_ID].outdoorCoilMin, -1.5);
    assert.equal(state.copStats[AC_ID].highHzMs, 3 * 60000);
    assert.equal(state.copStats[AC_ID].frostHoldMs, 3 * 60000);
    assert.equal(state.copStats[AC_ID].rampMs, 3 * 60000);

    // +2m Midea cuts out in cruise (heating -> idle) -> increments cycles to 1
    s.attributes.hvac_action = 'idle';
    recordCopTick(ac, s, rsCruise, 0, 34, t0 + 5 * 60000, 18);
    assert.equal(state.copStats[AC_ID].cycles, 1);
    assert.equal(state.copStats[AC_ID].idleMs, 2 * 60000);

    // +2m intentional coast idle must NOT increment cycles
    s.attributes.hvac_action = 'heating';
    recordCopTick(ac, s, rsCruise, 26, 37, t0 + 7 * 60000, 18);
    s.attributes.hvac_action = 'idle';
    recordCopTick(ac, s, { ...rsCruise, modeTag: 'coast' }, 0, 22, t0 + 9 * 60000, 18);
    assert.equal(state.copStats[AC_ID].cycles, 1);

    // Defrost (81 Hz, -15°C) counts as defMs and does NOT pollute heating hzMax or indoorCoilMax
    s.attributes.hvac_action = 'heating';
    recordCopTick(ac, s, { ...rsCruise, modeTag: 'defrost-hold' }, 81, -15, t0 + 12 * 60000, 18);
    assert.equal(state.copStats[AC_ID].defMs, 3 * 60000);
    assert.equal(state.copStats[AC_ID].hzMax, 56);

    // Reaches 60m mark -> logs [COP] summary and resets bucket
    state.states['sensor.152832117696006_total_energy_consumption'].state = '123.85';
    state.copStats[AC_ID].startTs = t0 - 50 * 60000;
    recordCopTick(ac, s, rsCruise, 26, 36, t0 + 13 * 60000, 18);
    assert.equal(state.copStats[AC_ID].cycles, 0);
    assert.equal(state.copStats[AC_ID].runMs, 0);
    assert.equal(state.copStats[AC_ID].startKwh, 123.85);
  });
});

describe('getTargetBlock', () => {
  beforeEach(() => {
    state.config.schedule = [
      { time: '05:00', ac: 'all', temp: 17, mode: 'heat', fan: 'auto' },
      { time: '09:30', ac: 'all', temp: 21, mode: 'heat', fan: 'auto' },
      { time: '09:30', ac: AC_ID, temp: 22.5, mode: 'heat', fan: 'low' },
      { time: '23:00', ac: 'all', temp: 17, mode: 'off', fan: 'auto' }
    ];
  });

  it('gives specific AC block precedence over "all" at the same timestamp', () => {
    const block = getTargetBlock(AC_ID, '09:30');
    assert.equal(block.temp, 22.5);
    assert.equal(block.fan, 'low');
  });

  it('wraps around midnight to the last block of the previous day', () => {
    const block = getTargetBlock(AC_ID, '03:15');
    assert.equal(block.time, '23:00');
    assert.equal(block.mode, 'off');
  });

  it('applies day-specific blocks only on matching days and overrides all-days at the same time', () => {
    state.config.schedule.push(
      { time: '09:30', ac: 'all', temp: 19, mode: 'heat', fan: 'auto', days: ['Sat', 'Sun'] }
    );
    assert.equal(getTargetBlock(AC2_ID, '09:30', 'Mon').temp, 21);
    assert.equal(getTargetBlock(AC2_ID, '09:30', 'Sat').temp, 19);
  });

  it('wraps around midnight to yesterday’s last matching block', () => {
    state.config.schedule = [
      { time: '08:00', ac: 'all', temp: 20, mode: 'heat', fan: 'auto', days: ['Sat'] },
      { time: '22:00', ac: 'all', temp: 16, mode: 'heat', fan: 'low', days: ['Fri'] }
    ];
    const block = getTargetBlock(AC_ID, '03:00', 'Sat');
    assert.equal(block.time, '22:00');
    assert.equal(block.temp, 16);
  });
});

describe('getSensorError', () => {
  beforeEach(resetState);

  it('returns null when sensor is fresh and numeric', () => {
    assert.equal(getSensorError(SENSOR_ID), null);
  });

  it('returns error string when sensor is stale (>maxAgeHours) or unavailable', () => {
    state.states[SENSOR_ID].last_reported = new Date(Date.now() - 3 * 3600000).toISOString();
    assert.ok(getSensorError(SENSOR_ID));
    assert.equal(getSensorError(SENSOR_ID, 4), null);

    state.states[SENSOR_ID].last_reported = new Date().toISOString();
    state.states[SENSOR_ID].state = 'unavailable';
    assert.ok(getSensorError(SENSOR_ID));
  });
});

describe('away state persistence', () => {
  beforeEach(resetState);

  it('saves and restores awayDecision and lastAwayPromptAt across restarts', () => {
    const tmpFile = path.join(os.tmpdir(), `ac-away-state-${Date.now()}.json`);
    try {
      state.awayDecision = 'off';
      state.lastAwayPromptAt = 1700000000000;
      saveAwayState(tmpFile);

      state.awayDecision = null;
      state.lastAwayPromptAt = 0;
      loadAwayState(tmpFile);

      assert.equal(state.awayDecision, 'off');
      assert.equal(state.lastAwayPromptAt, 1700000000000);
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  });
});

describe('evaluateLogic', () => {
  beforeEach(resetState);

  it('skips evaluation when master toggle is off', () => {
    state.states['input_boolean.master'].state = 'off';
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    evaluateLogic(fakeWs);
    assert.equal(sent.length, 0);
  });

  it('keeps ACs on by default when zone.home is 0 and sends a persistent sticky prompt once without repeating', () => {
    state.states['zone.home'].state = '0';
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    // First tick: sends persistent sticky prompt on dedicated ac_away channel, does NOT turn off AC
    evaluateLogic(fakeWs);
    assert.equal(sent.find(m => m.domain === 'climate' && m.service === 'turn_off'), undefined);
    const prompts1 = sent.filter(m => m.domain === 'notify' && m.service_data?.data?.tag === 'ac_away_prompt');
    assert.equal(prompts1.length, 1);
    assert.match(prompts1[0].service_data.title, /AC is still ON/);
    assert.match(prompts1[0].service_data.message, /24\+ hours/);
    assert.equal(prompts1[0].service_data.data.channel, 'ac_away');
    assert.equal(prompts1[0].service_data.data.importance, 'default');
    assert.equal(prompts1[0].service_data.data.persistent, true);
    assert.equal(prompts1[0].service_data.data.sticky, true);
    assert.equal(prompts1[0].service_data.data.vibrationPattern, undefined);
    assert.equal(prompts1[0].service_data.data.priority, undefined);
    assert.equal(prompts1[0].service_data.data.actions.length, 2);

    // 30 minutes later: still does NOT re-prompt
    state.lastAwayPromptAt = Date.now() - 30 * 60000;
    evaluateLogic(fakeWs);
    assert.equal(sent.filter(m => m.domain === 'notify' && m.service_data?.data?.tag === 'ac_away_prompt').length, 1);
  });

  it('turns off ACs and clears prompt when user taps AC_AWAY_OFF', () => {
    state.states['zone.home'].state = '0';
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    handleNotificationAction(fakeWs, 'AC_AWAY_OFF');

    const clearCall = sent.find(m => m.domain === 'notify' && m.service_data?.message === 'clear_notification');
    assert.ok(clearCall, 'expected clear_notification');
    const turnOff = sent.find(m => m.domain === 'climate' && m.service === 'turn_off');
    assert.ok(turnOff, 'expected climate.turn_off service call');
    assert.deepEqual(turnOff.target.entity_id, [AC_ID]);
  });

  it('keeps ACs on, clears prompt, and stops re-prompting when user taps AC_AWAY_KEEP', () => {
    state.states['zone.home'].state = '0';
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    handleNotificationAction(fakeWs, 'AC_AWAY_KEEP');
    evaluateLogic(fakeWs);

    assert.equal(sent.find(m => m.domain === 'climate' && m.service === 'turn_off'), undefined);
    const clearCall = sent.find(m => m.domain === 'notify' && m.service_data?.message === 'clear_notification');
    assert.ok(clearCall);
    const rePrompts = sent.filter(m => m.domain === 'notify' && m.service_data?.data?.actions);
    assert.equal(rePrompts.length, 0);
  });

  it('resets away decision and clears notification when returning home', () => {
    state.awayDecision = 'keep';
    state.lastAwayPromptAt = Date.now();
    state.states['zone.home'].state = '1';
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    evaluateLogic(fakeWs);

    assert.equal(state.awayDecision, null);
    assert.equal(state.lastAwayPromptAt, 0);
    assert.ok(sent.find(m => m.domain === 'notify' && m.service_data?.message === 'clear_notification'));
  });

  it('does not falsely shut down when zone.home is unavailable or unknown', () => {
    state.states['zone.home'].state = 'unavailable';
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    evaluateLogic(fakeWs);

    const turnOff = sent.find(m => m.domain === 'climate' && m.service === 'turn_off');
    assert.equal(turnOff, undefined);
  });

  it('keeps ACs running without prompting when zone.home is 0 if guest mode is on', () => {
    state.config.guest = 'input_boolean.guest';
    state.states['zone.home'].state = '0';
    state.states['input_boolean.guest'] = { state: 'on' };
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    evaluateLogic(fakeWs);

    assert.equal(sent.find(m => m.domain === 'climate' && m.service === 'turn_off'), undefined);
    assert.equal(sent.find(m => m.domain === 'notify' && m.service_data?.data?.tag === 'ac_away_prompt'), undefined);
  });

  it('debounces open-window shutoff for 3 continuous minutes before turning off ACs', () => {
    state.states[WINDOW_ID].state = 'on';
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    // Just opened: records timestamp, does NOT shut down yet
    evaluateLogic(fakeWs);
    assert.equal(sent.find(m => m.domain === 'climate' && m.service === 'turn_off'), undefined);
    assert.ok(state.windowOpenSince[WINDOW_ID]);

    // Closed before 3 minutes: clears timer
    state.states[WINDOW_ID].state = 'off';
    evaluateLogic(fakeWs);
    assert.equal(state.windowOpenSince[WINDOW_ID], undefined);

    // Open for 3 minutes: shuts down ACs
    state.states[WINDOW_ID].state = 'on';
    state.windowOpenSince[WINDOW_ID] = Date.now() - 3 * 60000;
    evaluateLogic(fakeWs);

    const turnOff = sent.find(m => m.domain === 'climate' && m.service === 'turn_off');
    assert.ok(turnOff, 'expected climate.turn_off service call');
    assert.deepEqual(turnOff.target.entity_id, [AC_ID]);
  });

  it('turns off an AC when its active schedule block has mode "off"', () => {
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 17, mode: 'off', fan: 'auto' }];
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    evaluateLogic(fakeWs);

    const turnOff = sent.find(m => m.domain === 'climate' && m.service === 'turn_off');
    assert.ok(turnOff);
    assert.deepEqual(turnOff.target.entity_id, [AC_ID]);
  });

  it('holds setpoint/fan and debounces room sensor offline alerts for 5m, then falls back, repeats every 20m, and clears on recovery', () => {
    state.states[AC_ID].attributes.temperature = 19;
    state.states[AC_ID].attributes.fan_mode = 'medium';
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };
    const key = `room_sensor:${AC_ID}`;
    const tag = `ac_health_${key.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    const getAlerts = () => sent.filter(m => m.domain === 'notify' && m.service_data?.data?.tag === tag && m.service_data?.message !== 'clear_notification');

    // Establish normal running state first (19°C, medium fan)
    evaluateLogic(fakeWs);
    sent.length = 0;
    state.lastCmds = {};

    // Brief ZHA unavailable blip (< 5m): holds 19°C and medium fan, sends zero commands and zero alerts
    state.states[SENSOR_ID].state = 'unavailable';
    evaluateLogic(fakeWs);
    assert.equal(sent.filter(m => m.domain === 'climate').length, 0);
    assert.equal(getAlerts().length, 0);
    assert.ok(state.healthAlerts[key]);

    // Recovers within 5m -> clears tracker silently (no notification or clear_notification)
    state.states[SENSOR_ID].state = '16.3';
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(state.healthAlerts[key], undefined);
    assert.equal(sent.length, 0);

    // Sustained stale/offline >= 5m -> falls back to clamped targetTemp (17°C), fan=auto, and sends MEDIUM alert
    state.states[SENSOR_ID].last_reported = new Date(Date.now() - 4 * 3600000).toISOString();
    evaluateLogic(fakeWs);
    assert.equal(getAlerts().length, 0);
    state.healthAlerts[key].since = Date.now() - 5 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    const setTemp1 = sent.find(m => m.domain === 'climate' && m.service === 'set_temperature');
    assert.equal(setTemp1.service_data.temperature, 17);
    assert.equal(getAlerts().length, 1);
    assert.match(getAlerts()[0].service_data.title, /\[MEDIUM\] Livingroom AC sensor offline/);
    assert.equal(getAlerts()[0].service_data.data.channel, 'ac_health_medium');

    // Immediate re-eval does not spam
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getAlerts().length, 1);

    // 20 minutes later -> repeats alert
    state.healthAlerts[key].lastNotifiedAt = Date.now() - 20 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getAlerts().length, 2);

    // Recovers -> clears notification
    state.states[SENSOR_ID].last_reported = new Date().toISOString();
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(state.healthAlerts[key], undefined);
    assert.equal(sent.filter(m => m.domain === 'notify' && m.service_data?.message === 'clear_notification' && m.service_data?.data?.tag === tag).length, 1);
  });

  it('debounces AC offline warnings for 5 minutes, repeats every 20m with HIGH severity, and clears on recovery', () => {
    state.config.acs.push({ entity_id: AC2_ID, temp_sensor: '' });
    state.states[AC2_ID] = { state: 'unavailable', attributes: { friendly_name: 'Bedroom AC' } };
    state.states[AC_ID].attributes.temperature = 19;

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };
    const key = `ac_offline:${AC2_ID}`;
    const tag = `ac_health_${key.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    const getAlerts = () => sent.filter(m => m.domain === 'notify' && m.service_data?.data?.tag === tag && m.service_data?.message !== 'clear_notification');

    // First detection: no offline alert yet
    evaluateLogic(fakeWs);
    assert.equal(getAlerts().length, 0);

    // 6 minutes later: HIGH alert fires once
    state.healthAlerts[key].since = Date.now() - 6 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getAlerts().length, 1);
    assert.match(getAlerts()[0].service_data.title, /\[HIGH\] Bedroom AC offline/);
    assert.equal(getAlerts()[0].service_data.data.channel, 'ac_health_high');

    // Next evaluation: still only 1 alert; 20 minutes later -> repeats
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getAlerts().length, 1);
    state.healthAlerts[key].lastNotifiedAt = Date.now() - 20 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getAlerts().length, 2);

    // Comes back online -> clears notification
    state.states[AC2_ID].state = 'heat';
    state.states[AC2_ID].attributes.temperature = 17;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(state.healthAlerts[key], undefined);
    assert.equal(sent.filter(m => m.domain === 'notify' && m.service_data?.message === 'clear_notification' && m.service_data?.data?.tag === tag).length, 1);
  });

  it('sends set_fan_mode immediately when only fan changed and cancels pending fan timer', () => {
    state.states[AC_ID].attributes.temperature = 17;
    state.states[AC_ID].attributes.fan_mode = 'medium';
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 17, mode: 'heat', fan: 'high' }];

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    // First call: both temp (17->19) and fan (medium->high) change -> fan is staggered
    evaluateLogic(fakeWs);
    assert.ok(state.pendingFanTimers[AC_ID], 'expected staggered fan timer');
    assert.equal(sent.filter(m => m.service === 'set_fan_mode').length, 0);

    // Temp updates in HA before 3s timer fires -> second call sends fan immediately and clears timer
    state.states[AC_ID].attributes.temperature = 19;
    evaluateLogic(fakeWs);
    assert.equal(state.pendingFanTimers[AC_ID], undefined);
    const fanCalls = sent.filter(m => m.domain === 'climate' && m.service === 'set_fan_mode');
    assert.equal(fanCalls.length, 1);
    assert.equal(fanCalls[0].service_data.fan_mode, 'high');
  });

  it('sends screen_display LED command only once on schedule change, not on subsequent ticks', () => {
    state.states['switch.152832117696006_screen_display'] = { state: 'on' };
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 17, mode: 'heat', fan: 'auto', led: false }];

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    // First tick: schedule changed + temp mismatch -> LED turn_off sent once
    evaluateLogic(fakeWs);
    assert.equal(sent.filter(m => m.domain === 'switch' && m.service === 'turn_off').length, 1);

    // Second tick: AC ignored LED (still 'on') and temp mismatches again -> LED is NOT retried
    evaluateLogic(fakeWs);
    assert.equal(sent.filter(m => m.domain === 'switch' && m.service === 'turn_off').length, 1);
  });

  it('omits hvac_mode on same-mode set_temperature tweaks and includes it when switching modes', () => {
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    // Already in 'heat' mode: temp 17->19 should NOT include hvac_mode
    evaluateLogic(fakeWs);
    const sameModeCall = sent.find(m => m.domain === 'climate' && m.service === 'set_temperature');
    assert.ok(sameModeCall);
    assert.deepEqual(sameModeCall.service_data, { temperature: 19 });

    // Turning on from 'off' mode: MUST include hvac_mode
    sent.length = 0;
    state.lastCmds = {};
    state.states[AC_ID].state = 'off';
    evaluateLogic(fakeWs);
    const modeSwitchCall = sent.find(m => m.domain === 'climate' && m.service === 'set_temperature');
    assert.ok(modeSwitchCall);
    assert.deepEqual(modeSwitchCall.service_data, { temperature: 19, hvac_mode: 'heat' });
  });

  it('auto-clears any non-none preset (sleep/away) and frost_protect switch, and notifies once per glitch to reset flaps', () => {
    state.states[AC_ID].attributes.preset_mode = 'sleep';
    state.states['switch.152832117696006_frost_protect'] = { state: 'on' };
    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    evaluateLogic(fakeWs);

    const presetCall = sent.find(m => m.domain === 'climate' && m.service === 'set_preset_mode');
    assert.ok(presetCall, 'expected climate.set_preset_mode call');
    assert.equal(presetCall.service_data.preset_mode, 'none');
    const frostCall = sent.find(m => m.domain === 'switch' && m.service === 'turn_off' && m.target.entity_id.includes('switch.152832117696006_frost_protect'));
    assert.ok(frostCall, 'expected frost_protect switch.turn_off call');

    const flapAlerts1 = sent.filter(m => m.domain === 'notify' && m.service_data?.title?.includes('Action needed: Livingroom AC flaps'));
    assert.equal(flapAlerts1.length, 1);
    assert.match(flapAlerts1[0].service_data.message, /You need to use the remote to point the flaps back down.*"sleep" preset \(preset was auto-cleared\)/);

    // Second tick while still stuck in sleep: does not re-notify
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    const flapAlerts2 = sent.filter(m => m.domain === 'notify' && m.service_data?.title?.includes('Action needed: Livingroom AC flaps'));
    assert.equal(flapAlerts2.length, 1);

    // Clears to none, then glitches again later into 'away' -> notifies again
    state.states[AC_ID].attributes.preset_mode = 'none';
    evaluateLogic(fakeWs);
    state.lastCmds = {};
    state.states[AC_ID].attributes.preset_mode = 'away';
    evaluateLogic(fakeWs);
    const flapAlerts3 = sent.filter(m => m.domain === 'notify' && m.service_data?.title?.includes('Action needed: Livingroom AC flaps'));
    assert.equal(flapAlerts3.length, 2);
  });

  it('enforces swing_mode off when block swing is false/omitted and vertical when block swing is true', () => {
    state.states[AC_ID].attributes.temperature = 19;
    state.states[AC_ID].attributes.fan_mode = 'medium';
    state.states[AC_ID].attributes.swing_mode = 'vertical';
    state.states[AC_ID].attributes.swing_modes = ['off', 'vertical'];
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 17, mode: 'heat', fan: 'auto', swing: false }];

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    // Glitch turned swing on while block has swing=false -> forces swing_mode off
    evaluateLogic(fakeWs);
    const swingOff = sent.find(m => m.domain === 'climate' && m.service === 'set_swing_mode');
    assert.ok(swingOff, 'expected set_swing_mode off');
    assert.equal(swingOff.service_data.swing_mode, 'off');

    // Block enables swing=true while AC swing is off -> forces swing_mode vertical
    sent.length = 0;
    state.lastCmds = {};
    state.states[AC_ID].attributes.swing_mode = 'off';
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 17, mode: 'heat', fan: 'auto', swing: true }];
    evaluateLogic(fakeWs);
    const swingOn = sent.find(m => m.domain === 'climate' && m.service === 'set_swing_mode');
    assert.ok(swingOn, 'expected set_swing_mode vertical');
    assert.equal(swingOn.service_data.swing_mode, 'vertical');
  });

  it('staggers set_swing_mode when set_temperature is sent in the same tick and clears timer once temp matches', () => {
    state.states[AC_ID].attributes.temperature = 17;
    state.states[AC_ID].attributes.fan_mode = 'medium';
    state.states[AC_ID].attributes.swing_mode = 'horizontal';
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 17, mode: 'heat', fan: 'auto', swing: false }];

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    // First call: both temp (17->19) and swing (horizontal->off) change -> swing is staggered
    evaluateLogic(fakeWs);
    assert.ok(state.pendingSwingTimers[AC_ID], 'expected staggered swing timer');
    assert.equal(sent.filter(m => m.service === 'set_swing_mode').length, 0);

    // Temp updates in HA before timer fires -> second call sends swing immediately and clears timer
    state.states[AC_ID].attributes.temperature = 19;
    evaluateLogic(fakeWs);
    assert.equal(state.pendingSwingTimers[AC_ID], undefined);
    const swingCalls = sent.filter(m => m.domain === 'climate' && m.service === 'set_swing_mode');
    assert.equal(swingCalls.length, 1);
    assert.equal(swingCalls[0].service_data.swing_mode, 'off');
  });

  it('sends screen_display LED once on quiet schedule change (temp/fan/swing already match) and never retries', () => {
    state.states[AC_ID].attributes.temperature = 19;
    state.states[AC_ID].attributes.fan_mode = 'medium';
    state.states[AC_ID].attributes.swing_mode = 'off';
    state.states['switch.152832117696006_screen_display'] = { state: 'on' };
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 17, mode: 'heat', fan: 'auto', led: false, swing: false }];

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    // Quiet schedule transition: temp/fan/swing all match, LED still fires once
    evaluateLogic(fakeWs);
    assert.equal(sent.filter(m => m.domain === 'switch' && m.service === 'turn_off').length, 1);

    // Next tick: AC ignored LED (still 'on') -> NOT retried
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(sent.filter(m => m.domain === 'switch' && m.service === 'turn_off').length, 1);
  });

  it('alerts every 20 minutes when AC internal temp is frozen at an impossible reading and clears when recovered', () => {
    state.config.acs = [{ entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 }];
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 18, mode: 'heat', fan: 'auto' }];
    state.states[SENSOR_ID].state = '18.1';
    state.states[AC_ID].attributes.current_temperature = 20;
    state.states[AC_ID].attributes.temperature = 22;
    state.states[HZ_ID] = { state: '37' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '42' };

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };
    const key = `ac_temp:${AC_ID}`;
    const tag = `ac_health_${key.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    const getStuckAlerts = () => sent.filter(m => m.domain === 'notify' && m.service_data?.data?.tag === tag && m.service_data?.message !== 'clear_notification');

    // First detection: starts timer, no alert yet
    evaluateLogic(fakeWs);
    assert.equal(getStuckAlerts().length, 0);
    assert.equal(state.healthAlerts[key].val, 20);

    // 20 minutes later still frozen at 20°C with hot coil (42°C) -> sends first HIGH alert
    state.healthAlerts[key].since = Date.now() - 20 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getStuckAlerts().length, 1);
    assert.equal(getStuckAlerts()[0].service_data.data.channel, 'ac_health_high');
    assert.match(getStuckAlerts()[0].service_data.title, /\[HIGH\] Livingroom AC acTemp stuck/);
    assert.match(getStuckAlerts()[0].service_data.message, /Stuck at 20°C for 20m/);

    // 10 minutes after first alert -> does NOT re-alert yet
    state.healthAlerts[key].since = Date.now() - 30 * 60000;
    state.healthAlerts[key].lastNotifiedAt = Date.now() - 10 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getStuckAlerts().length, 1);

    // 20 minutes after first alert -> repeats notification
    state.healthAlerts[key].since = Date.now() - 40 * 60000;
    state.healthAlerts[key].lastNotifiedAt = Date.now() - 20 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getStuckAlerts().length, 2);

    // acTemp unfreezes to normal 25°C -> clears notification and resets tracker
    state.states[AC_ID].attributes.current_temperature = 25;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(state.healthAlerts[key], undefined);
    const clearCalls = sent.filter(m => m.domain === 'notify' && m.service_data?.message === 'clear_notification' && m.service_data?.data?.tag === tag);
    assert.equal(clearCalls.length, 1);

    // Also detects stuck-high while idle (hz=0, acTemp=24.5 >= indoorCoil=21.5 + 1.5)
    state.states[AC_ID].attributes.current_temperature = 24.5;
    state.states[HZ_ID] = { state: '0' };
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '21.5' };
    evaluateLogic(fakeWs);
    assert.equal(state.healthAlerts[key].val, 24.5);
    state.healthAlerts[key].since = Date.now() - 21 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getStuckAlerts().length, 3);

    // Also detects sustained out-of-range glitch (e.g. 59°C during coast) after 20 minutes
    state.states[AC_ID].attributes.current_temperature = 59;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(state.healthAlerts[key].val, 59);
    state.healthAlerts[key].since = Date.now() - 21 * 60000;
    state.healthAlerts[key].lastNotifiedAt = 0;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getStuckAlerts().length, 4);
    assert.match(getStuckAlerts()[3].service_data.message, /Stuck at 59°C for 21m/);
  });

  it('monitors frozen indoor coil, Hz, kWh, and stale outdoor temp in unified health checks with severity, 20m repeat, control fallback, and auto-clear', () => {
    state.config.acs = [{ entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 }];
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 18, mode: 'heat', fan: 'auto' }];
    state.config.outdoor_temp = OUTDOOR_ID;
    state.outdoorTrend = { anchor: 8, dir: 'up' };
    state.states[SENSOR_ID].state = '17.5';
    state.states[AC_ID].attributes.current_temperature = 25;
    state.states[AC_ID].attributes.temperature = 24;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '10' }; // stuck cold (< 15°C)
    state.states[HZ_ID] = { state: '45' };
    state.states[OUTDOOR_ID] = { state: 'unavailable', last_reported: new Date().toISOString(), attributes: { friendly_name: 'Outdoor Temp' } };

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };
    const alertsFor = key => {
      const tag = `ac_health_${key.replace(/[^a-zA-Z0-9_]/g, '_')}`;
      return sent.filter(m => m.domain === 'notify' && m.service_data?.data?.tag === tag && m.service_data?.message !== 'clear_notification');
    };
    const clearsFor = key => {
      const tag = `ac_health_${key.replace(/[^a-zA-Z0-9_]/g, '_')}`;
      return sent.filter(m => m.domain === 'notify' && m.service_data?.data?.tag === tag && m.service_data?.message === 'clear_notification');
    };

    // Tick 1: outdoor_temp debounces for 5m (keeps outdoorTrend during brief ZHA blips); indoor coil & kWh start 20m timers
    evaluateLogic(fakeWs);
    assert.deepEqual(state.outdoorTrend, { anchor: 8, dir: 'up' });
    assert.equal(alertsFor('outdoor_temp').length, 0);
    assert.equal(alertsFor(`indoor_coil:${AC_ID}`).length, 0);
    assert.equal(alertsFor(`kwh:${AC_ID}`).length, 0);
    assert.equal(state.healthAlerts[`hz:${AC_ID}`], undefined); // indoor coil<15 must NOT falsely trip Hz

    // 5 minutes later: outdoor_temp alerts (LOW) and resets outdoorTrend to null
    state.healthAlerts.outdoor_temp.since = Date.now() - 5 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(state.outdoorTrend, null);
    assert.equal(alertsFor('outdoor_temp').length, 1);
    assert.match(alertsFor('outdoor_temp')[0].service_data.title, /\[LOW\] Outdoor temp offline/);
    assert.equal(alertsFor('outdoor_temp')[0].service_data.data.channel, 'ac_health_low');

    // LOW alerts repeat every 60m (stays silent at 45m, repeats at 60m)
    state.healthAlerts.outdoor_temp.lastNotifiedAt = Date.now() - 45 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(alertsFor('outdoor_temp').length, 1);

    state.healthAlerts.outdoor_temp.lastNotifiedAt = Date.now() - 60 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(alertsFor('outdoor_temp').length, 2);

    // 20 minutes later: indoor coil stuck cold (HIGH) and kWh frozen while heating (LOW) both alert; getEffectiveTemp ignores frozen indoor coil (exits defrost-hold into cruise)
    state.healthAlerts[`indoor_coil:${AC_ID}`].since = Date.now() - 20 * 60000;
    state.healthAlerts[`kwh:${AC_ID}`].since = Date.now() - 20 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(alertsFor(`indoor_coil:${AC_ID}`).length, 1);
    assert.match(alertsFor(`indoor_coil:${AC_ID}`)[0].service_data.title, /\[HIGH\] Livingroom AC indoor coil stuck/);
    assert.equal(alertsFor(`indoor_coil:${AC_ID}`)[0].service_data.data.channel, 'ac_health_high');
    assert.equal(state.roomState[AC_ID].modeTag, 'cruise'); // frozen indoorCoil=10 ignored (not trapped in defrost-hold)
    assert.equal(alertsFor(`kwh:${AC_ID}`).length, 1);
    assert.match(alertsFor(`kwh:${AC_ID}`)[0].service_data.title, /\[LOW\] Livingroom AC kWh frozen/);
    assert.equal(alertsFor(`kwh:${AC_ID}`)[0].service_data.data.channel, 'ac_health_low');

    // Outdoor temp flat for 6h (<8h threshold) does NOT trigger stale alert
    state.states['sensor.152832117696006_total_energy_consumption'].state = '123.46';
    state.states[INDOOR_COIL_SENSOR_ID].state = '42'; // indoor coil recovers -> clears indoor coil alert
    state.states[OUTDOOR_ID] = { state: '5.5', last_reported: new Date(Date.now() - 6 * 3600000).toISOString(), attributes: { friendly_name: 'Outdoor Temp' } };
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(clearsFor(`kwh:${AC_ID}`).length, 1);
    assert.equal(clearsFor(`indoor_coil:${AC_ID}`).length, 1);
    assert.equal(clearsFor('outdoor_temp').length, 1);

    // Check 5: Hz frozen at 0 while indoorCoil=42°C & heating -> MEDIUM alert after 20m, and getEffectiveTemp/Fan ignore frozen Hz=0
    state.states[HZ_ID].state = '0';
    state.states[AC_ID].attributes.hvac_action = 'heating';
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(alertsFor(`hz:${AC_ID}`).length, 0);
    state.healthAlerts[`hz:${AC_ID}`].since = Date.now() - 20 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(alertsFor(`hz:${AC_ID}`).length, 1);
    assert.match(alertsFor(`hz:${AC_ID}`)[0].service_data.title, /\[MEDIUM\] Livingroom AC Hz stuck/);
    assert.equal(alertsFor(`hz:${AC_ID}`)[0].service_data.data.channel, 'ac_health_medium');
  });

  it('attaches actionable buttons to health alerts and handles Reload integration and Restart AC taps', () => {
    state.config.acs = [{ entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 }];
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 18, mode: 'heat', fan: 'auto' }];
    state.config.outdoor_temp = OUTDOOR_ID;
    state.states[SENSOR_ID].state = '17.5';
    state.states[AC_ID].attributes.current_temperature = 20;
    state.states[AC_ID].attributes.temperature = 24;
    state.states[INDOOR_COIL_SENSOR_ID] = { state: '42' };
    state.states[HZ_ID] = { state: '45' };
    state.states[OUTDOOR_ID] = { state: 'unavailable', last_reported: new Date().toISOString(), attributes: { friendly_name: 'Outdoor Temp' } };

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    evaluateLogic(fakeWs);
    state.healthAlerts.outdoor_temp.since = Date.now() - 5 * 60000;
    state.healthAlerts[`ac_temp:${AC_ID}`].since = Date.now() - 20 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);

    const outdoorAlert = sent.find(m => m.domain === 'notify' && m.service_data?.data?.tag === 'ac_health_outdoor_temp' && m.service_data?.message !== 'clear_notification');
    assert.deepEqual(outdoorAlert.service_data.data.actions, [{ action: `AC_HEALTH_RELOAD:${OUTDOOR_ID}`, title: 'Reload integration' }]);

    const acTempTag = `ac_health_ac_temp_${AC_ID.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    const acTempAlert = sent.find(m => m.domain === 'notify' && m.service_data?.data?.tag === acTempTag && m.service_data?.message !== 'clear_notification');
    assert.deepEqual(acTempAlert.service_data.data.actions, [
      { action: `AC_HEALTH_RESTART:${AC_ID}`, title: 'Restart AC' },
      { action: `AC_HEALTH_RELOAD:${AC_ID}`, title: 'Reload integration' }
    ]);

    // Tap Reload integration -> calls homeassistant.reload_config_entry targeting the entity and dismisses alert
    sent.length = 0;
    state.lastCmds = {};
    handleNotificationAction(fakeWs, `AC_HEALTH_RELOAD:${OUTDOOR_ID}`);
    const reloadCall = sent.find(m => m.domain === 'homeassistant' && m.service === 'reload_config_entry');
    assert.ok(reloadCall);
    assert.deepEqual(reloadCall.target.entity_id, [OUTDOOR_ID]);
    assert.ok(sent.find(m => m.domain === 'notify' && m.service_data?.message === 'clear_notification' && m.service_data?.data?.tag === 'ac_health_outdoor_temp'));

    // Tap Restart AC -> turns AC off, resets roomState, and dismisses alert (normal state_changed brings it back on)
    sent.length = 0;
    state.lastCmds = {};
    handleNotificationAction(fakeWs, `AC_HEALTH_RESTART:${AC_ID}`);
    const turnOff = sent.find(m => m.domain === 'climate' && m.service === 'turn_off');
    assert.ok(turnOff);
    assert.deepEqual(turnOff.target.entity_id, [AC_ID]);
    assert.equal(state.roomState[AC_ID], undefined);
    assert.ok(sent.find(m => m.domain === 'notify' && m.service_data?.message === 'clear_notification' && m.service_data?.data?.tag === acTempTag));
  });

  it('stays silently in coast on restart when AC is already idle at min_temp and low fan inside coast deadband', () => {
    state.config.acs = [{ entity_id: AC_ID, temp_sensor: SENSOR_ID, heat_offset: -3, temp_multiplier: 5 }];
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 18.5, mode: 'heat', fan: 'auto' }];
    state.states[SENSOR_ID].state = '18.34';
    state.states[AC_ID].attributes.current_temperature = 20.5;
    state.states[AC_ID].attributes.temperature = 17;
    state.states[AC_ID].attributes.fan_mode = 'low';
    state.states[AC_ID].attributes.hvac_action = 'idle';
    state.states[HZ_ID] = { state: '0' };

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };

    evaluateLogic(fakeWs);
    assert.equal(sent.length, 0);
    assert.equal(state.roomState[AC_ID].modeTag, 'coast');
  });

  it('prompts to turn on backup heater after 20m <= target-1.8°C, handles No/ignore re-asks, and turns on climate or switch backup heater', () => {
    const BACKUP_CLIMATE = 'climate.moes_thermostat';
    const BACKUP_PLUG = 'switch.space_heater_plug';
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 18, mode: 'heat', fan: 'auto' }];
    state.config.backup_heater = BACKUP_CLIMATE;
    state.states[BACKUP_CLIMATE] = { state: 'off', attributes: { friendly_name: 'Gas Radiators', temperature: 16, min_temp: 10, max_temp: 30 } };
    state.states[SENSOR_ID].state = '16.2'; // 1.8°C below 18°C target

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };
    const getPrompts = () => sent.filter(m => m.domain === 'notify' && m.service_data?.data?.tag === 'ac_backup_prompt' && m.service_data?.message !== 'clear_notification');

    // First detection: starts 20m timer, does NOT prompt yet
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 0);
    assert.ok(state.backupState.coldSince > 0);

    // 20 minutes later still <= 16.2°C -> sends Yes/No prompt naming the backup heater
    state.backupState.coldSince = Date.now() - 20 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 1);
    assert.match(getPrompts()[0].service_data.title, /ACs can't keep up/);
    assert.match(getPrompts()[0].service_data.message, /Turn ON Gas Radiators\?/);
    assert.deepEqual(getPrompts()[0].service_data.data.actions, [
      { action: 'AC_BACKUP_ON', title: 'Yes, turn ON' },
      { action: 'AC_BACKUP_NO_ON', title: 'No' }
    ]);

    // Ignored (no response): stays silent at 30m, re-asks after 60m
    state.backupState.promptAt = Date.now() - 30 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 1);

    state.backupState.promptAt = Date.now() - 60 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 2);

    // User taps "No" -> clears notification and does NOT re-ask on timeout alone while temp stays flat
    handleNotificationAction(fakeWs, 'AC_BACKUP_NO_ON');
    assert.equal(state.backupState.declined, true);
    state.backupState.promptAt = Date.now() - 120 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 2);

    // Drops another 0.5°C colder (16.2 -> 15.7°C) -> re-asks even after "No"
    state.states[SENSOR_ID].state = '15.7';
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 3);

    // User taps "Yes, turn ON" on climate.* with low setpoint (16°C < 19°C) -> calls set_temperature with hvac_mode=heat
    sent.length = 0;
    state.lastCmds = {};
    handleNotificationAction(fakeWs, 'AC_BACKUP_ON');
    const setTemp = sent.find(m => m.domain === 'climate' && m.service === 'set_temperature' && m.target?.entity_id?.includes(BACKUP_CLIMATE));
    assert.ok(setTemp);
    assert.deepEqual(setTemp.service_data, { temperature: 19, hvac_mode: 'heat' });

    // Climate.* already >= 19°C -> calls set_hvac_mode only
    sent.length = 0;
    state.lastCmds = {};
    state.states[BACKUP_CLIMATE].attributes.temperature = 21;
    handleNotificationAction(fakeWs, 'AC_BACKUP_ON');
    const setMode = sent.find(m => m.domain === 'climate' && m.service === 'set_hvac_mode' && m.target?.entity_id?.includes(BACKUP_CLIMATE));
    assert.ok(setMode);
    assert.deepEqual(setMode.service_data, { hvac_mode: 'heat' });

    // Switch.* smart plug backup heater -> calls switch.turn_on
    sent.length = 0;
    state.lastCmds = {};
    state.config.backup_heater = BACKUP_PLUG;
    state.states[BACKUP_PLUG] = { state: 'off', attributes: { friendly_name: 'Space Heater' } };
    handleNotificationAction(fakeWs, 'AC_BACKUP_ON');
    const plugOn = sent.find(m => m.domain === 'switch' && m.service === 'turn_on' && m.target?.entity_id?.includes(BACKUP_PLUG));
    assert.ok(plugOn);
  });

  it('prompts to turn off backup heater when rooms reach >= target-0.2°C or when leaving home, with clean No/ignore re-ask rules', () => {
    const BACKUP_CLIMATE = 'climate.moes_thermostat';
    state.config.schedule = [{ time: '00:00', ac: 'all', temp: 18, mode: 'heat', fan: 'auto' }];
    state.config.backup_heater = BACKUP_CLIMATE;
    state.states[BACKUP_CLIMATE] = { state: 'heat', attributes: { friendly_name: 'Gas Radiators', temperature: 20 } };
    state.states[SENSOR_ID].state = '17.4'; // still below 17.8°C recovery

    const sent = [];
    const fakeWs = { readyState: 1, send: msg => sent.push(JSON.parse(msg)) };
    const getPrompts = () => sent.filter(m => m.domain === 'notify' && m.service_data?.data?.tag === 'ac_backup_prompt' && m.service_data?.message !== 'clear_notification');
    const getClears = () => sent.filter(m => m.domain === 'notify' && m.service_data?.data?.tag === 'ac_backup_prompt' && m.service_data?.message === 'clear_notification');

    // Room still warming (17.4°C < 17.8°C) -> no prompt
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 0);

    // Room reaches 17.8°C (>= target - 0.2°C) -> prompts to turn OFF backup heater
    state.states[SENSOR_ID].state = '17.8';
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 1);
    assert.match(getPrompts()[0].service_data.title, /Rooms warmed up — Gas Radiators is ON/);

    // Ignored: re-asks after 30 minutes
    state.backupState.promptAt = Date.now() - 30 * 60000;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 2);

    // User taps "No, keep ON" -> stays silent on timeout and +0.5°C, re-asks at +1.0°C warmer (18.8°C)
    handleNotificationAction(fakeWs, 'AC_BACKUP_NO_OFF');
    state.backupState.promptAt = Date.now() - 60 * 60000;
    state.states[SENSOR_ID].state = '18.3';
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 2);

    state.states[SENSOR_ID].state = '18.8';
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 3);

    // Everyone leaves the house (even with awayDecision='off') -> immediately prompts away OFF question
    state.awayDecision = 'off';
    state.states['zone.home'].state = '0';
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(getPrompts().length, 4);
    assert.match(getPrompts()[3].service_data.title, /Left the house — Gas Radiators is ON/);

    // User taps "Yes, turn OFF" -> calls climate.turn_off on backup heater
    sent.length = 0;
    state.lastCmds = {};
    handleNotificationAction(fakeWs, 'AC_BACKUP_OFF');
    const turnOff = sent.find(m => m.domain === 'climate' && m.service === 'turn_off' && m.target?.entity_id?.includes(BACKUP_CLIMATE));
    assert.ok(turnOff);

    // When HA confirms backup heater is off -> state resets cleanly; auto-clears stale prompt if turned off manually
    state.states[BACKUP_CLIMATE].state = 'off';
    state.states['zone.home'].state = '1';
    state.backupState = { coldSince: 0, promptType: 'off_warm', promptAt: Date.now(), promptTemp: 18, declined: false };
    sent.length = 0;
    state.lastCmds = {};
    evaluateLogic(fakeWs);
    assert.equal(state.backupState.promptType, null);
    assert.equal(getClears().length, 1);
  });
});
