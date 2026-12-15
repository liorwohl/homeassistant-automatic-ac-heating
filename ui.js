import { LitElement, html, css } from 'lit';

const ALL_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

class ConfigPage extends LitElement {
  static styles = css`
    :host {
      /* Light Mode Defaults */
      --card-background: #ffffff;
      --text-main: #212121;
      --text-muted: #727272;
      --border-color: #e0e0e0;
      --accent-color: #03a9f4;
      --danger-color: #f44336;
      --button-text-color: #ffffff;

      /* Dark Mode Overrides */
      @media (prefers-color-scheme: dark) {
        --card-background: #1c1c1c;
        --text-main: #e1e1e1;
        --text-muted: #9b9b9b;
        --border-color: #444444;
      }

      display: block;
      color: var(--text-main);
      font-family: Roboto, sans-serif;
      font-size: 14px;
      max-width: 57rem;
      margin: 0 auto;
    }

    h2 {
      color: var(--text-main);
      font-size: 1.75rem;
      margin-bottom: 1.5rem;
    }

    label, h3 {
      display: block;
      color: var(--text-main);
      font-size: 1.15rem;
      font-weight: 500;
      margin: 0 0 0.25rem 0;
    }

    a {
      color: var(--accent-color);
      text-decoration: none;
      &:hover { text-decoration: underline; }
    }

    select, input:not([type="checkbox"]) {
      padding: 0.5rem 0.75rem;
      border: 1px solid var(--border-color);
      border-radius: 0.25rem;
      background-color: var(--card-background);
      color: var(--text-main);
      font-size: 1rem;
      outline: none;
      color-scheme: light dark;
      &:focus {
        border-color: var(--accent-color);
      }
    }

    input[type="checkbox"] {
      cursor: pointer;
    }

    select {
      max-width: stretch;
    }

    select[multiple] {
      height: 8.5rem;
    }

    .line {
      display: block;
    }

    .split-line {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5em;
    }

    .hint {
      color: var(--text-muted);
      font-size: 0.75rem;
      margin: 0 0 0.2rem 0;
    }

    .form-group {
      background: var(--card-background);
      padding: 1.15rem;
      margin-bottom: 1.15rem;
      border-radius: 0.75rem;
      box-shadow: 0px 2px 1px -1px rgba(0, 0, 0, 0.2), 0px 1px 1px 0px rgba(0, 0, 0, 0.14), 0px 1px 3px 0px rgba(0, 0, 0, 0.12);
    }

    .box-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 0.75rem;
      margin-bottom: 0.75rem;

      .item-box {
        flex: 0 1 16rem;
        min-width: 0;
        padding: 0.75rem;
        border: 1px solid var(--border-color);
        border-radius: 0.5rem;
      }
    }

    .field, .checkbox-field {
      display: flex;
      margin-bottom: 0.5rem;
    }

    .checkbox-field {
      cursor: pointer;
      gap: 0.4rem;
    }

    .checkboxes-group {
      display: flex;
      flex-wrap: wrap;
      gap: 0.15rem 0.5rem;
      label {
        display: inline-flex;
        align-items: center;
        gap: 0.2rem;
        font-size: 0.8rem;
        cursor: pointer;
      }
    }

    .field {
      flex-direction: column;
      gap: 0.2rem;
    }

    details {
      margin: 0.5rem 0 0.65rem 0;

      > summary {
        cursor: pointer;
        font-size: 0.85rem;
        font-weight: 500;
        color: var(--text-muted);
        margin-bottom: 0.5rem;
      }
    }

    input[type="range"] {
      flex: 1;
      min-width: 0;
      padding: 0;
      accent-color: var(--accent-color);
      cursor: pointer;
    }

    .field-label {
      font-size: 0.75rem;
      font-weight: 500;
      color: var(--accent-color);
      margin: 0;
    }

    .form-actions {
      display: flex;
      justify-content: flex-end;
      gap: 0.75rem;
    }

    button {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      background-color: var(--accent-color);
      color: var(--button-text-color);
      border: none;
      border-radius: 0.25rem;
      padding: 0.6rem 1rem;
      font-size: 1rem;
      line-height: 1;
      font-weight: 500;
      cursor: pointer;

      &:hover {
        filter: brightness(110%);
      }

      &.delete-button { background-color: var(--danger-color); }
      &.cancel-button { background-color: var(--text-muted); }
    }

    .icon {
      font-size: 0.9em;
      font-style: normal;
    }

    .timelines {
      display: flex;
      flex-direction: column;
      gap: 0.75rem;
      margin: 0.75rem 0 1rem 0;

      .timeline {
        display: flex;
        flex-direction: column;
        gap: 0.2rem;

        .bar {
          display: flex;
          height: 2.35rem;
          border-radius: 0.35rem;
          overflow: hidden;

          .segment {
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            line-height: 1.15;
            font-size: 0.75rem;
            font-weight: 500;
            color: #fff;
            overflow: hidden;
            white-space: nowrap;
            border-right: 1px solid var(--card-background);
            &:last-child { border-right: 0; }
            &.heat { background: #ff7043; }
            &.cool { background: #03a9f4; }
            &.dry  { background: #26a69a; }
            &.off  { background: #757575; }
          }
        }
      }

      .ticks {
        display: flex;
        font-size: 0.7rem;
        color: var(--text-muted);

        .tick {
          overflow: hidden;
          white-space: nowrap;
        }
      }
    }
  `;

  static properties = {
    config: { type: Object },
    entities: { type: Array }
  };

  constructor() {
    super();
    this.config = { acs: [], windows: [], master: '', guest: '', zone: '', outdoor_temp: '', schedule: [] };
    this.entities = [];
  }

  async connectedCallback() {
    super.connectedCallback();
    const entitiesResponse = await fetch('api/entities');
    this.entities = await entitiesResponse.json();
    await this.loadConfig();
  }

  getAcDefaults(entityId) {
    const entity = this.entities.find(e => e.entity_id === entityId);
    return {
      min_temp: entity?.attributes?.min_temp ?? 17,
      max_temp: entity?.attributes?.max_temp ?? 30
    };
  }

  hasTempSensor(acValue) {
    if (acValue === 'all') {
      return this.config.acs.some(ac => ac.entity_id && ac.temp_sensor);
    }
    return Boolean(this.config.acs.find(ac => ac.entity_id === acValue)?.temp_sensor);
  }

  async loadConfig() {
    const configResponse = await fetch('api/config');
    this.config = await configResponse.json();
    if (!this.config.acs.length) { this.addAc(); }
    if (!this.config.schedule.length) { this.addBlock(); }
  }

  getOptions(domain) {
    return this.entities
      .filter(e => e.entity_id.startsWith(domain))
      .map(e => html`<option value="${e.entity_id}">${e.attributes.friendly_name || e.entity_id}</option>`);
  }

  handleMultiSelect(e, key) {
    const selected = Array.from(e.target.selectedOptions).map(o => o.value);
    this.config = { ...this.config, [key]: selected };
  }

  handleSelect(e, key) {
    this.config = { ...this.config, [key]: e.target.value };
  }

  addAc() {
    this.config.acs = [...this.config.acs, { entity_id: '', temp_sensor: '' }];
    this.requestUpdate();
  }

  removeAc(index) {
    const entityId = this.config.acs[index]?.entity_id;
    if (this.config.schedule.some(b => b.ac === entityId)) {
      alert('This AC is used in a schedule block. Remove or reassign those schedule blocks first.');
      return;
    }
    this.config.acs = this.config.acs.filter((_, i) => i !== index);
    this.requestUpdate();
  }

  updateAc(index, field, value) {
    const ac = this.config.acs[index];
    const numericFields = new Set(['min_temp', 'max_temp', 'heat_offset', 'temp_multiplier', 'ceiling_pool_delta', 'fan_high_hz', 'coil_overheat_temp']);
    ac[field] = value === '' && numericFields.has(field)
      ? ''
      : (numericFields.has(field) ? Number.parseFloat(value) : value);
    if (field === 'entity_id') {
      Object.assign(ac, this.getAcDefaults(value));
    }
    this.requestUpdate();
  }

  addBlock() {
    this.config.schedule = [...this.config.schedule, { time: '07:00', ac: 'all', temp: 22, mode: 'heat', fan: 'auto', max_fan: 'high', days: [...ALL_DAYS], led: true }];
    this.requestUpdate();
  }

  removeBlock(index) {
    this.config.schedule = this.config.schedule.filter((_, i) => i !== index);
    this.requestUpdate();
  }

  updateBlock(index, field, value) {
    this.config.schedule[index][field] = field === 'temp' ? Number.parseFloat(value) : value;
    this.requestUpdate();
  }

  toggleBlockDay(index, day, checked) {
    const block = this.config.schedule[index];
    const current = block.days ?? [...ALL_DAYS];
    block.days = checked
      ? ALL_DAYS.filter(d => current.includes(d) || d === day)
      : current.filter(d => d !== day);
    this.requestUpdate();
  }

  sortBlocks() {
    this.config.schedule.sort((a, b) => a.time.localeCompare(b.time));
    this.requestUpdate();
  }

  toMins(time) {
    const [h, m] = time.split(':').map(Number);
    return h * 60 + m;
  }

  async saveConfig() {
    this.sortBlocks();
    await fetch('api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(this.config)
    });
    alert('Configuration Saved & Applied!');
    this.requestUpdate();
  }

  async toggleEntity(entityId) {
    if (!entityId) { return; }
    await fetch('api/toggleEntity', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entity_id: entityId })
    });
    this.requestUpdate();
  }

  buildSegments(blocks, prevBlock) {
    const segs = [];
    const firstStart = this.toMins(blocks[0].time);
    if (firstStart > 0 && prevBlock) {
      segs.push({ block: prevBlock, start: 0, end: firstStart, labelTime: '' });
    }
    blocks.forEach((block, i) => {
      const start = this.toMins(block.time);
      const end = i + 1 < blocks.length ? this.toMins(blocks[i + 1].time) : 1440;
      if (end > start) {
        segs.push({ block, start, end, labelTime: block.time });
      }
    });
    return segs;
  }

  getTimelineRows(selectedAcs, climates) {
    const specificIds = [...new Set(this.config.schedule.map(b => b.ac).filter(ac => ac && ac !== 'all'))];
    const targets = [
      { id: 'all', name: 'All ACs' },
      ...specificIds.map(id => ({ id, name: climates.find(e => e.entity_id === id)?.attributes?.friendly_name || selectedAcs.find(ac => ac.entity_id === id)?.entity_id || id }))
    ];

    const hasDay = (b, day) => !b.days || b.days.includes(day);
    const specificity = b => (b.ac !== 'all' ? 2 : 0) + (b.days && b.days.length < 7 ? 1 : 0);
    const getDayBlocks = (id, day) => [...new Map(
      this.config.schedule
        .filter(b => b.time && (b.ac === 'all' || b.ac === id) && hasDay(b, day))
        .sort((a, b) => a.time.localeCompare(b.time) || (specificity(a) - specificity(b)))
        .map(b => [b.time, b])
    ).values()];

    const blockSig = b => b && [b.mode, b.temp, b.fan, b.max_fan || 'high'];
    const allKeys = {};
    const rows = [];

    for (const { id, name } of targets) {
      const dayBlocks = ALL_DAYS.map(day => getDayBlocks(id, day));
      const groups = new Map();

      ALL_DAYS.forEach((day, i) => {
        const blocks = dayBlocks[i];
        if (!blocks.length) { return; }

        let prevBlock = null;
        for (let offset = 1; offset <= 7; offset++) {
          const prev = dayBlocks[(i - offset + 7) % 7];
          if (prev.length) { prevBlock = prev.at(-1); break; }
        }

        const carry = this.toMins(blocks[0].time) > 0 ? blockSig(prevBlock) : null;
        const key = JSON.stringify([carry, ...blocks.map(b => [b.time, ...blockSig(b)])]);
        if (id === 'all') { allKeys[day] = key; }
        else if (key === allKeys[day]) { return; }
        if (!groups.has(key)) { groups.set(key, { days: [], blocks, prevBlock }); }
        groups.get(key).days.push(day);
      });

      const sorted = [...groups.values()].sort((a, b) => b.days.length - a.days.length);
      for (const { days, blocks, prevBlock } of sorted) {
        const label = days.length === 7 ? name : `${name} (${days.join(', ')})`;
        rows.push({ name: label, segs: this.buildSegments(blocks, prevBlock) });
      }
    }
    return rows;
  }

  render() {
    const climates = this.entities.filter(e => e.entity_id.startsWith('climate.'));
    const tempSensors = this.entities.filter(e => e.entity_id.startsWith('sensor.') && e.attributes?.device_class === 'temperature');
    const outdoorEntities = this.entities.filter(e => e.entity_id.startsWith('weather.') || (e.entity_id.startsWith('sensor.') && e.attributes?.device_class === 'temperature'));
    const selectedAcs = this.config.acs.filter(ac => ac.entity_id);
    const timelineRows = this.getTimelineRows(selectedAcs, climates);
    const isMobile = window.matchMedia('(pointer: coarse)').matches;
    const multiKey = /Mac/i.test(navigator.userAgent) ? '⌘ Cmd' : 'Ctrl';

    return html`
      <h2>Automatic AC Heating Configuration</h2>

      <form @submit="${e => { e.preventDefault(); this.saveConfig(); }}">

        <div class="form-group">
          <label for="master">Master Toggle</label>
          <p class="hint">Pauses all scheduling and shutoffs when this toggle is off. Needs an <b>input_boolean</b> helper from <a href="/config/helpers" target="_top">Settings > Devices & Services > Helpers</a>.</p>

          <div class="split-line">

            <select id="master" .value="${this.config.master}" @change="${e => this.handleSelect(e, 'master')}">
              <option value="">-- None --</option>
              ${this.getOptions('input_boolean')}
            </select>

            ${this.config.master ? html`
              <label for="masterSwitch">
                Toggle Master Switch:
                <input
                  id="masterSwitch"
                  type="checkbox"
                  .checked="${this.entities.find(e => e.entity_id === this.config.master)?.state === 'on'}"
                  @change="${() => this.toggleEntity(this.config.master)}"
                />
                <span class="hint line">(App scheduling is ${this.entities.find(e => e.entity_id === this.config.master)?.state === 'on' ? 'active' : 'disabled'})</span>
              </label>
            ` : ''}

          </div>
        </div>

        <div class="form-group">
          <label>Presence Detection</label>
          <div class="field">
            <label for="zone" class="field-label">Home Zone</label>
            <p class="hint">Sends a notification asking whether to turn off the ACs when everyone leaves.</p>
            <p class="hint"><b>Keep ACs ON for normal outings</b> — turning them off only saves energy when away for 24+ hours.</p>
            <select id="zone" .value="${this.config.zone}" @change="${e => this.handleSelect(e, 'zone')}">
              <option value="">-- Select --</option>
              ${this.getOptions('zone')}
            </select>
          </div>
          ${this.config.zone ? html`
            <div class="field">
              <label for="guestMode" class="field-label">Guest Mode Toggle</label>
              <p class="hint">Skips away notifications when guests are over. Needs an <b>input_boolean</b> helper from <a href="/config/helpers" target="_top">Settings > Devices & Services > Helpers</a>.</p>
              <div class="split-line">
                <select id="guestMode" .value="${this.config.guest}" @change="${e => this.handleSelect(e, 'guest')}">
                  <option value="">-- None --</option>
                  ${this.getOptions('input_boolean')}
                </select>

                ${this.config.guest ? html`
                  <label for="guestSwitch">
                    Toggle Guest Mode Switch:
                    <input
                      id="guestSwitch"
                      type="checkbox"
                      .checked="${this.entities.find(e => e.entity_id === this.config.guest)?.state === 'on'}"
                      @change="${() => this.toggleEntity(this.config.guest)}"
                    />
                    <span class="hint line">(${this.entities.find(e => e.entity_id === this.config.guest)?.state === 'on' ? 'Guest mode is ON - Home zone not checked' : 'Guest mode is OFF - Will ask via notification when no one is home'})</span>
                  </label>
                ` : ''}
              </div>
            </div>
          ` : ''}
        </div>

        <div class="form-group">
          <h3>Climate Entities (ACs)</h3>
          <p class="hint">Select your ACs and pair a room sensor for accurate temperature and fan control. Leave the tuning fields at default unless needed.</p>
          <div class="box-grid">
            ${this.config.acs.map((ac, i) => html`
              <div class="item-box">
                <div class="field">
                  <label for="acEntity-${i}" class="field-label">AC Entity</label>
                  <p class="hint">Climate entity to control.</p>
                  <select id="acEntity-${i}" .value="${ac.entity_id || ''}" @change="${e => this.updateAc(i, 'entity_id', e.target.value)}">
                    <option value="">-- Select AC --</option>
                    ${climates.map(e => html`
                      <option value="${e.entity_id}" ?selected="${e.entity_id === ac.entity_id}">
                        ${e.attributes.friendly_name || e.entity_id}
                      </option>
                    `)}
                  </select>
                </div>
                <div class="field">
                  <label for="acSensor-${i}" class="field-label">Room Temperature Sensor</label>
                  <p class="hint">Uses this room sensor instead of the AC's built-in sensor.</p>
                  <select id="acSensor-${i}" .value="${ac.temp_sensor || ''}" @change="${e => this.updateAc(i, 'temp_sensor', e.target.value)}">
                    <option value="">-- No External Sensor --</option>
                    ${tempSensors.map(e => html`
                      <option value="${e.entity_id}" ?selected="${e.entity_id === ac.temp_sensor}">
                        ${e.attributes.friendly_name || e.entity_id}
                      </option>
                    `)}
                  </select>
                </div>
                ${ac.temp_sensor ? html`
                  <details>
                    <summary>Advanced</summary>
                    <div class="field">
                      <label for="acMinTemp-${i}" class="field-label">Min Temp (°C)</label>
                      <p class="hint">Lowest target the app can set on the AC.</p>
                      <input
                        id="acMinTemp-${i}"
                        type="number"
                        step="1"
                        required
                        .value="${ac.min_temp ?? ''}"
                        @change="${e => this.updateAc(i, 'min_temp', e.target.value)}"
                      >
                    </div>
                    <div class="field">
                      <label for="acMaxTemp-${i}" class="field-label">Max Temp (°C)</label>
                      <p class="hint">Highest target the app can set on the AC.</p>
                      <input
                        id="acMaxTemp-${i}"
                        type="number"
                        step="1"
                        required
                        .value="${ac.max_temp ?? ''}"
                        @change="${e => this.updateAc(i, 'max_temp', e.target.value)}"
                      >
                    </div>
                    <div class="field">
                      <label for="acOffset-${i}" class="field-label">Heat Offset (°C)</label>
                      <p class="hint">Shifts the AC target relative to its own reading in heat mode (Default: -3°C).</p>
                      <div class="split-line">
                        <input id="acOffset-${i}" type="range" min="-8" max="4" step="0.5" .value="${ac.heat_offset ?? -3}" @input="${e => this.updateAc(i, 'heat_offset', e.target.value)}">
                        <span class="hint">${ac.heat_offset ?? -3}°C</span>
                      </div>
                    </div>
                    <div class="field">
                      <label for="acMult-${i}" class="field-label">Temperature Multiplier</label>
                      <p class="hint">How aggressively the AC reacts to the gap between room and target temp (Default: 1).</p>
                      <div class="split-line">
                        <input id="acMult-${i}" type="range" min="1" max="10" step="0.5" .value="${ac.temp_multiplier ?? 1}" @input="${e => this.updateAc(i, 'temp_multiplier', e.target.value)}">
                        <span class="hint">${ac.temp_multiplier ?? 1}×</span>
                      </div>
                    </div>
                    <div class="field">
                      <label for="acCeilingDelta-${i}" class="field-label">Ceiling Pool Δ (°C)</label>
                      <p class="hint">AC-to-room temp gap that forces high fan (Default: 8°C).</p>
                      <div class="split-line">
                        <input id="acCeilingDelta-${i}" type="range" min="2" max="15" step="0.5" .value="${ac.ceiling_pool_delta ?? 8}" @input="${e => this.updateAc(i, 'ceiling_pool_delta', e.target.value)}">
                        <span class="hint">${ac.ceiling_pool_delta ?? 8}°C</span>
                      </div>
                    </div>
                    <div class="field">
                      <label for="acHighHz-${i}" class="field-label">High Fan Hz</label>
                      <p class="hint">Compressor Hz that forces high fan. Only applies when schedule fan speed is set to Auto (Default: 40 Hz).</p>
                      <div class="split-line">
                        <input id="acHighHz-${i}" type="range" min="15" max="85" step="1" .value="${ac.fan_high_hz ?? 40}" @input="${e => this.updateAc(i, 'fan_high_hz', e.target.value)}">
                        <span class="hint">${ac.fan_high_hz ?? 40} Hz</span>
                      </div>
                    </div>
                    <div class="field">
                      <label for="acOverheat-${i}" class="field-label">Coil Overheat Guard (°C)</label>
                      <p class="hint">Forces high fan and holds setpoint above this coil temp. High fan override only applies when schedule fan speed is set to Auto (Default: 46°C).</p>
                      <div class="split-line">
                        <input id="acOverheat-${i}" type="range" min="30" max="60" step="1" .value="${ac.coil_overheat_temp ?? 46}" @input="${e => this.updateAc(i, 'coil_overheat_temp', e.target.value)}">
                        <span class="hint">${ac.coil_overheat_temp ?? 46}°C</span>
                      </div>
                    </div>
                  </details>
                ` : ''}
                <div class="form-actions">
                  <button
                    type="button"
                    class="delete-button"
                    @click="${() => this.removeAc(i)}"
                  ><i class="icon">🗑️</i> Delete</button>
                </div>
              </div>
            `)}
          </div>
          <div class="form-actions">
            <button type="button" @click="${this.addAc}"><i class="icon">➕</i> Add AC</button>
          </div>
        </div>

        <div class="form-group">
          <label for="windows">Window/Door Sensors</label>
          <p class="hint">Turns off all ACs if any selected window or door stays open for 3 minutes.${!isMobile ? html` Hold <b>${multiKey}</b> to select multiple.` : ''}</p>
          <select id="windows" multiple @change="${e => this.handleMultiSelect(e, 'windows')}">
            ${this.entities.filter(e => e.entity_id.startsWith('binary_sensor')).map(e => html`
              <option value="${e.entity_id}" ?selected="${this.config.windows.includes(e.entity_id)}">
                ${e.attributes.friendly_name || e.entity_id}
              </option>
            `)}
          </select>
        </div>

        <div class="form-group">
          <label for="outdoorTemp">Outdoor Temperature (for logs)</label>
          <p class="hint">Logs outdoor temperature with heartbeats for efficiency tracking.</p>
          <select id="outdoorTemp" .value="${this.config.outdoor_temp || ''}" @change="${e => this.handleSelect(e, 'outdoor_temp')}">
            <option value="">-- None --</option>
            ${outdoorEntities.map(e => html`
              <option value="${e.entity_id}" ?selected="${e.entity_id === this.config.outdoor_temp}">
                ${e.attributes.friendly_name || e.entity_id}
              </option>
            `)}
          </select>
        </div>

        <div class="form-group">
          <h3>Schedule Blocks</h3>
          <p class="hint"><b>Keep one flat temperature all day to save money.</b> Varying temperatures is supported, but reheating usually costs more.</p>
          <p class="hint">Blocks sort automatically by time.</p>
          <div class="box-grid">
            ${this.config.schedule.map((block, i) => html`
              <div class="item-box">
                <div class="field">
                  <label for="blockTime-${i}" class="field-label">Time</label>
                  <input
                    id="blockTime-${i}"
                    type="time"
                    .value="${block.time}"
                    @change="${e => this.updateBlock(i, 'time', e.target.value)}"
                  >
                </div>
                <div class="field">
                  <label for="blockAc-${i}" class="field-label">AC</label>
                  <select id="blockAc-${i}" .value="${block.ac}" @change="${e => this.updateBlock(i, 'ac', e.target.value)}">
                    <option value="all" ?selected="${block.ac === 'all'}">All</option>
                    ${selectedAcs.map(ac => {
                      const entity = climates.find(e => e.entity_id === ac.entity_id);
                      return html`
                        <option value="${ac.entity_id}" ?selected="${block.ac === ac.entity_id}">
                          ${entity?.attributes?.friendly_name || ac.entity_id}
                        </option>
                      `;
                    })}
                  </select>
                </div>
                <div class="field">
                  <label for="blockMode-${i}" class="field-label">Mode</label>
                  <select id="blockMode-${i}" .value="${block.mode}" @change="${e => this.updateBlock(i, 'mode', e.target.value)}">
                    <option value="heat">Heat</option>
                    <option value="cool">Cool</option>
                    <option value="dry">Dry</option>
                    <option value="off">Off</option>
                  </select>
                </div>
                <div class="field">
                  <label for="blockTemp-${i}" class="field-label">Target Temperature (°C)</label>
                  <div class="split-line">
                    <input id="blockTemp-${i}" type="range" .value="${block.temp}" step="0.5" min="14" max="26" @input="${e => this.updateBlock(i, 'temp', e.target.value)}">
                    <span class="hint">${block.temp}°C</span>
                  </div>
                </div>
                <div class="field">
                  <label for="blockFan-${i}" class="field-label">Fan Speed</label>
                  <select id="blockFan-${i}" .value="${block.fan}" @change="${e => this.updateBlock(i, 'fan', e.target.value)}">
                    <option value="auto">Auto</option>
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                    <option value="quiet">Quiet</option>
                  </select>
                </div>
                ${block.fan === 'auto' && this.hasTempSensor(block.ac) ? html`
                  <div class="field">
                    <label for="blockMaxFan-${i}" class="field-label">Max Auto Fan</label>
                    <select id="blockMaxFan-${i}" .value="${block.max_fan || 'high'}" @change="${e => this.updateBlock(i, 'max_fan', e.target.value)}">
                      <option value="high" ?selected="${(block.max_fan || 'high') === 'high'}">High</option>
                      <option value="medium" ?selected="${block.max_fan === 'medium'}">Medium</option>
                      <option value="low" ?selected="${block.max_fan === 'low'}">Low</option>
                    </select>
                  </div>
                ` : ''}
                <div class="field">
                  <span class="field-label">Days</span>
                  <div class="checkboxes-group">
                    ${ALL_DAYS.map(day => html`
                      <label>
                        <input
                          type="checkbox"
                          .checked="${!block.days || block.days.includes(day)}"
                          @change="${e => this.toggleBlockDay(i, day, e.target.checked)}"
                        > ${day}
                      </label>
                    `)}
                  </div>
                </div>
                <label class="checkbox-field" title="Toggle AC Display LED">
                  <input
                    type="checkbox"
                    .checked="${block.led !== false}"
                    @change="${e => this.updateBlock(i, 'led', e.target.checked)}"
                  > LED
                </label>
                <div class="form-actions">
                  <button type="button" class="delete-button" @click="${() => this.removeBlock(i)}"><i class="icon">🗑️</i> Delete</button>
                </div>
              </div>
            `)}
          </div>
          <div class="form-actions">
            <button type="button" @click="${this.addBlock}"><i class="icon">➕</i> Add Time Block</button>
          </div>
        </div>

        <div class="form-group">
          <h3>Your Schedule</h3>
          <div class="timelines">
            ${timelineRows.map(({ name, segs }) => html`
              <div class="timeline">
                ${name ? html`<span class="field-label">${name}</span>` : ''}
                <div class="bar">
                  ${segs.map(({ block, start, end }) => html`
                    <div
                      class="segment ${block.mode}"
                      style="width: ${((end - start) / 1440) * 100}%"
                    >
                      ${block.mode === 'off'
                        ? 'OFF'
                        : html`<span>${block.temp}°</span><span class="fan">${block.fan}${block.fan === 'auto' && block.max_fan && block.max_fan !== 'high' ? ` (${block.max_fan})` : ''}</span>`}
                    </div>
                  `)}
                </div>
                <div class="ticks">
                  ${segs.map(({ start, end, labelTime }) => html`
                    <span class="tick" style="width: ${((end - start) / 1440) * 100}%">${labelTime}</span>
                  `)}
                </div>
              </div>
            `)}
          </div>
        </div>

        <div class="form-actions">
          <button type="button" class="cancel-button" @click="${this.loadConfig}"><i class="icon">↩️</i> Cancel</button>
          <button type="submit"><i class="icon">💾</i> Save Configuration</button>
        </div>
      </form>

      <p>
        <a href="./api/logs">See last 7 days logs here</a>
      </p>
    `;
  }
}

customElements.define('config-page', ConfigPage);