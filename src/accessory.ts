import { Service, PlatformAccessory, CharacteristicValue, Characteristic, WithUUID } from 'homebridge';
import { KumoV3Platform } from './platform';
import { KumoAPI, redactPayload } from './kumo-api';
import {
  DeviceStatus, DeviceProfile, Zone, Commands, MirrorState, SensorReading,
  FanSpeed, FAN_SPEEDS, VaneDirection, isVaneDirection, normalizeFanSpeed, normalizeCloudRegion,
} from './settings';
import {
  MIN_AUTO_BAND_C, cToF, capRange, enforceAutoBand, quantizeSetpointInRange,
  quantizeSetpointInRangeCelsius, sameSetpoint, thresholdRange,
} from './temperature';
import { join } from 'path';
import { EveHistoryStore, EveHistoryFeed, attachEveHistory } from './eve-history';
import { throwCommunicationFailure } from './no-response';
import { LockedControl, controlsTouchedBy, describeLocks } from './prohibits';

/**
 * Fan speed <-> HomeKit RotationSpeed, on the Fanv2 service.
 *
 * The slider carries ONLY the five real airflow levels, evenly spaced across the
 * whole range at 25% intervals: 0/25/50/75/100 map to FAN_SPEEDS[1..5]
 * (superQuiet..superPowerful). Every position is a distinct speed — no value is
 * duplicated and none is dead. `auto` is deliberately NOT on the slider.
 *
 * An earlier version put `auto` at 0 on the HeaterCooler's own RotationSpeed and
 * it was wrong twice over: RotationSpeed is a percentage, and 0 reads as "off"
 * everywhere else in HomeKit; and `auto` is not a point on the airflow ladder at
 * all — in auto the unit may be blowing at full power while a 0 slider claims it
 * is at its slowest. Auto is an orthogonal mode, so it belongs on the
 * characteristic HAP provides for exactly that, TargetFanState — which exists on
 * Fanv2 and not on HeaterCooler. That is the reason the fan moved services.
 *
 * 0 is the quietest speed, not "off". Power lives on the climate tile's Active,
 * and routing an off through the fan would put the heat pump back within reach of
 * a scene or voice command aimed at "the fan" (see setFanActive). Note the
 * trade-off this accepts: a fan reporting 0% can lead some controllers to send
 * 100% on activation, so watch for a unit coming on at full blast.
 *
 * All five speeds are offered on every unit regardless of `numberOfFanSpeeds`,
 * which is advisory — a unit reporting 3 accepted all five on live hardware.
 */
const FAN_PCT_STEP = 25;

/**
 * Vane position <-> HomeKit tilt angle, for the optional Slats service.
 * `horizontal` (blade flattest, air thrown furthest) is -90 and `vertical`
 * (blade pointing down) is +90, matching HAP's tilt convention. `auto` and
 * `swing` are not fixed angles and are therefore absent — they are expressed
 * through SwingMode and CurrentSlatState instead.
 */
const VANE_TILT: ReadonlyArray<{ vane: VaneDirection; angle: number }> = [
  { vane: 'horizontal', angle: -90 },
  { vane: 'midhorizontal', angle: -45 },
  { vane: 'midpoint', angle: 0 },
  { vane: 'midvertical', angle: 45 },
  { vane: 'vertical', angle: 90 },
];
const TILT_STEP = 45;

/** A mode the unit can be ON in, in the form it is sent. */
type ActiveMode = 'heat' | 'cool' | 'auto' | 'dry' | 'vent';

/** A mode the climate tile's own picker can show, and so can turn the unit on in. */
type PowerOnMode = 'heat' | 'cool' | 'auto';

export class KumoThermostatAccessory {
  private service: Service;

  private deviceSerial: string;
  private siteId: string;
  private currentStatus: DeviceStatus | null = null;
  // Non-null while the platform has given up on reaching this unit. It qualifies
  // currentStatus rather than replacing it: the cached status is kept (the Eve
  // history and the mirror still want the last real reading), it just stops being
  // offered to HomeKit as current. See failIfUnreachable.
  private unreachableReason: string | null = null;
  // Controls the unit reports as locked (indoorUnit.prohibits.effective), as last
  // read by the platform. Never consulted to refuse a write — see src/prohibits.ts.
  private lockedControls: ReadonlySet<LockedControl> = new Set();
  // When a command last drew the "locked" note, so a slider drag or a scene burst
  // cannot fill the log with it. Once a minute is often enough to sit beside the
  // command lines someone is reading when a change did not take.
  private lockNoteAt = 0;
  private hasHumiditySensor: boolean = false;
  private lastUpdateTimestamp: number = 0;
  private lastUpdateSource: 'streaming' | 'polling' | 'local' | 'none' = 'none';
  private lastLocalUpdateTs: number = 0;
  // While a local poll has arrived within this window, local is the authoritative
  // status source and cloud updates are dropped (the cloud lags ~7-10s and would
  // otherwise clobber fresher local data). Should exceed the local poll interval.
  private readonly LOCAL_AUTHORITATIVE_MS = 45000;

  // ---- Paired wireless sensor (cloud `sensor_update`) ---------------------
  // The unit quantizes its own roomTemp to 0.5°C before reporting it; the paired
  // wireless sensor reports ~6 decimals (22.30543 against the unit's 22.5), and
  // on three of the four units here the unit REGULATES from that sensor
  // (tempSource 'sensor0'), so the sensor is the real thermostat. The finer value
  // also removes a display ambiguity: 22.5°C is exactly 72.5°F, the one 0.5°C step
  // where a rounding renderer shows 73°F and a truncating one shows 72°F.
  //
  // PRECEDENCE. A cloud poll or streaming event carries the coarse roomTemp and
  // would otherwise clobber the fine value seconds after it arrives. This is
  // resolved the same way as LOCAL_AUTHORITATIVE_MS above, and deliberately not by
  // last-writer-wins: while a sensor reading is fresher than SENSOR_AUTHORITATIVE_MS,
  // the sensor is the authoritative temperature/humidity source and every update
  // path (streaming, cloud poll, local poll) has its coarse value SUBSTITUTED in
  // processZoneUpdate before it reaches either the cache or HomeKit. The rest of
  // the update applies untouched. That makes the outcome independent of arrival
  // order rather than racing it, and it fails safe: once the sensor stops
  // reporting the window lapses and the unit's own roomTemp takes over again.
  private sensorTemp: number | null = null;
  private sensorHumidity: number | null = null;
  private sensorReadingTs: number = 0;
  // Bounds how long a stale sensor value can hold the display. The cadence of
  // `sensor_update` has not been measured, so this is chosen rather than derived:
  // long enough to sit well clear of the 30s cloud poll it is protecting against,
  // short enough that a sensor that has gone quiet cannot pin CurrentTemperature
  // for long. If the sensor reports less often than this, the reading simply
  // decays to the unit's coarse roomTemp between reports — coarser, never wrong.
  private readonly SENSOR_AUTHORITATIVE_MS = 300000;
  private batteryService: Service | null = null;
  // Below this percent the sensor is reported as low. HAP has no threshold of its
  // own; 20% is the convention Homebridge accessories use.
  private readonly LOW_BATTERY_PCT = 20;
  // The sensor's most recent battery readings; HomeKit is shown their median. See
  // updateSensorBattery.
  private readonly batteryReadings: number[] = [];
  private readonly BATTERY_SMOOTHING_WINDOW = 9;

  private hasReceivedValidUpdate: boolean = false;
  private deviceProfile: DeviceProfile | null = null;
  private filterMaintenanceService: Service | null = null;
  private fanOnlyService: Service | null = null;
  private dryService: Service | null = null;
  private slatsService: Service | null = null;
  private humidityService: Service | null = null;
  private modelNumberSet: boolean = false;
  // SwingMode is a toggle, but the device stores one vane field. Turning swing
  // off has to restore *something*, so remember the last fixed position the unit
  // was actually seen in and go back to that ('auto' until we've seen one).
  private lastFixedVane: VaneDirection = 'auto';
  // SwingMode is only registered on units whose profile reports vane swing, so
  // track that rather than probing the service for the characteristic.
  private swingModeRegistered = false;
  private fanService: Service | null = null;
  // TargetFanState is a toggle, but the device stores one fan field whose values
  // include 'auto'. Switching back to MANUAL has to pick a speed, so remember the
  // last real one the unit was seen at. Mirrors lastFixedVane.
  private lastManualFan: FanSpeed = 'quiet';
  // Fan writes arriving in one HAP request are coalesced; see queueFanIntent.
  private pendingFan: { auto?: boolean; speed?: FanSpeed } | null = null;
  private fanFlushTimer: NodeJS.Timeout | null = null;
  private targetFanStateRegistered = false;
  // Timestamp (ms) of the most recent HomeKit "off" request. Within
  // OFF_SUPPRESS_WINDOW_MS of it, setpoint writes are suppressed (cached + echoed
  // but not sent). An "AC off" scene captures each thermostat's full state and
  // re-pushes its setpoints (TargetTemperature, and for an AUTO unit the two
  // threshold handles) alongside OFF; HomeKit dispatches them concurrently in an
  // arbitrary order. A setpoint landing after the off reaches the LAN adapter as
  // a bare, mode-less write (local commands carry no power field — see
  // local-api.ts) and powers the unit back on. The unit is being turned off —
  // there is nothing to set. Set synchronously before the off command's await so
  // sibling handlers in the same burst observe it; any active mode clears it.
  private offRequestedAt = 0;
  private readonly OFF_SUPPRESS_WINDOW_MS = 4000;

  // The off-suppression window above only catches setpoints dispatched *after*
  // the off. A scene's captured setpoint that lands just *before* it arrives
  // while the unit is still on, so it sends — and permanently rewrites the
  // stored setpoint. Observed live 2026-07-26: an "AC off" scene rewrote the
  // Living room's spCool to its stale captured 25°C, leaving a mirror target
  // 2.5°C off its source (mirroring is edge-triggered, so nothing corrected it
  // until the source next changed). Holding each setpoint write briefly closes
  // the gap in the other direction: an off landing during the hold cancels the
  // pending send. Keyed per setpoint so the two AUTO handles don't cancel each
  // other, with a generation counter so a drag only sends its final value.
  private readonly setpointWriteGen: Map<string, number> = new Map();
  // Display options already reported as hiding a supported mode, so the notice is
  // logged once per accessory rather than on every profile update.
  private readonly modeTileNoticed: Set<string> = new Set();
  private readonly SETPOINT_HOLD_MS = 1500;

  // A scene that turns on a unit that is OFF and picks its mode pushes Active=ON
  // and the mode (TargetHeaterCoolerState, or a Dry / Fan-only switch) together,
  // in either order. The mode write powers the unit on by itself; an ON sent
  // beside it carries the default mode and races it through the per-device queue,
  // so whichever lands last wins — a "heat" scene could leave the unit in AUTO.
  // setActive therefore holds an ON for an off unit for ACTIVE_ON_HOLD_MS and
  // drops it if a mode write was dispatched within that span on either side of it.
  // activeWriteGen lets a newer Active write cancel a held ON, which also collapses
  // a scene's duplicate ONs (climate tile and fan tile) into one and lets an off
  // right behind an on win. Ported from upstream ukaratay/homebridge-mitsubishi-
  // heatpump be29857 (2026-10-09). The hold matches SETPOINT_HOLD_MS, which covers
  // the same scene-burst spread.
  private modeWriteAt = 0;
  private activeWriteGen = 0;
  private readonly ACTIVE_ON_HOLD_MS = 1500;
  // Turn-ons still in flight: a held ON, or a mode write that has not landed yet.
  // This part is ours, not upstream's. A setpoint held in the same burst decides
  // whether the unit is on only once these have settled (holdSetpointWrite). The
  // ON hold is as long as the setpoint hold, so without this wait an "AC on at 22"
  // scene that carries no mode write would find the unit still off when its
  // setpoint's hold ran out, and cache the 22 without sending it — the
  // cached-and-lost failure on-scene-setpoint-lost.test.ts exists to prevent.
  private readonly powerOnsInFlight: Set<Promise<void>> = new Set();
  // When each setpoint field was last written and accepted. A poll landing inside
  // the adapter's apply window still reports the OLD value, and ingesting it both
  // flaps the tile and makes the reconcile below compare the device against our own
  // stale cache — observed live 2026-08-19: a 21.2 write logged "device holds 21.2,
  // we asked for 20.3", where 20.3 was what the poll had just overwritten. Must
  // outlast SETPOINT_RECONCILE_MS, which is the authority on what the device kept.
  private readonly setpointWriteAt: Map<string, number> = new Map();
  /**
   * The setpoint a write is CARRYING, from the moment HomeKit asks for it until
   * the device confirms or the write fails.
   *
   * `setpointWriteAt` alone was not enough to protect a write from a poll, because
   * it was stamped only once the command had succeeded — and the command waits
   * SETPOINT_HOLD_MS (1.5s) before it is even sent, so the whole hold was
   * unguarded. A poll landing in that window carried the pre-write value and was
   * pushed to HomeKit, which is what made a handle dragged from 26 to 22 visibly
   * jump back to 26 and then return to 22 a second later (observed 2026-08-22 on
   * two units). `currentStatus` cannot stand in for this: it still holds the OLD
   * value during the hold, which is exactly the value that must not win.
   */
  private readonly setpointPending: Map<string, number> = new Map();
  /** Eve history feed, when enabled and running under a real Homebridge. */
  private eveFeed?: EveHistoryFeed;
  private readonly SETPOINT_POLL_SUPPRESS_MS = 4000;
  // How long after an accepted setpoint write to re-read the unit and publish what
  // it actually stored. Long enough for the adapter to apply the write and answer
  // a fresh read; short enough that the tile settles while the user is still there.
  private readonly SETPOINT_RECONCILE_MS = 2000;

  // Listeners notified whenever this accessory's state actually changes. The
  // MirrorController subscribes to a *source* accessory here so it can push the
  // change to its target(s). Fired from processZoneUpdate (catches wall
  // thermostat / Kumo app / any observed change) and from the setters (catches a
  // HomeKit change to this unit without waiting for the streaming/local echo).
  private statusListeners: Array<(status: DeviceStatus) => void> = [];

  constructor(
    private readonly platform: KumoV3Platform,
    private readonly accessory: PlatformAccessory,
    private readonly kumoAPI: KumoAPI,
    // Unused: polling is site-level on the platform (platform.ts:startSitePoller),
    // and nothing per-accessory has a timer of its own. Kept because platform.ts
    // still passes it at both construction sites; removing it is a signature
    // change across that file and every test harness.
    _pollIntervalSeconds?: number,
  ) {
    this.deviceSerial = this.accessory.context.device.deviceSerial;
    this.siteId = this.accessory.context.device.siteId;

    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Mitsubishi')
      .setCharacteristic(this.platform.Characteristic.Model, 'Kumo Cloud Heat Pump')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, this.deviceSerial);

    // A ductless mini-split is a HeaterCooler, not a Thermostat. HeaterCooler
    // models what this hardware actually is: an on/off `Active` state separate
    // from the heat/cool/auto mode, a fan speed, and a swing control — none of
    // which the Thermostat service can express. Accessories cached by earlier
    // versions carry a Thermostat service; remove it, or the unit shows two
    // competing climate tiles and the Home app cannot decide which is primary.
    const staleThermostat = this.accessory.getService(this.platform.Service.Thermostat);
    if (staleThermostat) {
      this.accessory.removeService(staleThermostat);
      this.platform.log.info(
        `${accessory.context.device.displayName}: migrated Thermostat -> HeaterCooler. ` +
        'Automations that referenced the old thermostat controls must be recreated.',
      );
    }

    this.service = this.accessory.getService(this.platform.Service.HeaterCooler) ||
      this.accessory.addService(this.platform.Service.HeaterCooler);

    this.service.setCharacteristic(
      this.platform.Characteristic.Name,
      accessory.context.device.displayName,
    );

    // --- required ---
    this.service.getCharacteristic(this.platform.Characteristic.Active)
      .onGet(this.getActive.bind(this))
      .onSet(this.setActive.bind(this));

    this.service.getCharacteristic(this.platform.Characteristic.CurrentHeaterCoolerState)
      .onGet(this.getCurrentHeaterCoolerState.bind(this));

    this.service.getCharacteristic(this.platform.Characteristic.TargetHeaterCoolerState)
      .onGet(this.getTargetHeaterCoolerState.bind(this))
      .onSet(this.setTargetHeaterCoolerState.bind(this));

    this.service.getCharacteristic(this.platform.Characteristic.CurrentTemperature)
      .onGet(this.getCurrentTemperature.bind(this));

    // --- setpoints ---
    // On HeaterCooler these two ARE the setpoint controls in every mode, not just
    // AUTO: the Home app shows the heating threshold in HEAT, the cooling
    // threshold in COOL, and both as a range in AUTO. There is no single
    // TargetTemperature characteristic to also write the same device field, which
    // structurally removes the band-collapse bug that upstream PR #23 patched
    // around — the second writer simply does not exist any more.
    //
    // minStep stays 0.1 because the grid is Fahrenheit-anchored, not Celsius:
    // every write is snapped to the 0.5°C point nearest a whole °F by
    // quantizeSetpointInRange (see src/temperature.ts). A 0.5°C minStep would let
    // the Home slider offer half-degree Celsius steps that are not whole °F. Note
    // HAP applies minStep only on the outbound path, so the quantizer — not this
    // prop — is what actually holds the grid.
    const wideThresholdProps = { minValue: 10, maxValue: 35, minStep: 0.1 };

    // Give each threshold an in-range value BEFORE narrowing its range.
    //
    // HAP starts a brand-new HeatingThresholdTemperature at 0 — its own default
    // range begins there — which is below the minimum declared on the next line.
    // setProps re-validates the current value, so it logs
    //   "characteristic was supplied illegal value: number 0 exceeded minimum of 10"
    // and clamps. The clamp makes it harmless; the line in the log does not read
    // that way, and it fires once per unit on the first start after that unit is
    // added. No cached install ever showed it, because Homebridge persists
    // characteristic values in cachedAccessories and a returning unit comes back
    // with a real setpoint — which is why this survived every upgrade test and
    // surfaced only when three units were registered from scratch at once.
    // CoolingThresholdTemperature happens to default to 10 and never tripped it;
    // it is seeded the same way so the pair cannot drift apart if the props move.
    //
    // A unit that already has a usable value keeps it, and in every case the first
    // status read replaces this within seconds.
    const seedThreshold = (id: WithUUID<new () => Characteristic>): Characteristic => {
      const characteristic = this.service.getCharacteristic(id);
      if (typeof characteristic.value !== 'number'
        || characteristic.value < wideThresholdProps.minValue) {
        characteristic.updateValue(wideThresholdProps.minValue);
      }
      return characteristic;
    };

    seedThreshold(this.platform.Characteristic.HeatingThresholdTemperature)
      .setProps(wideThresholdProps)
      .onGet(this.getHeatingThresholdTemperature.bind(this))
      .onSet(this.setHeatingThresholdTemperature.bind(this));

    seedThreshold(this.platform.Characteristic.CoolingThresholdTemperature)
      .setProps(wideThresholdProps)
      .onGet(this.getCoolingThresholdTemperature.bind(this))
      .onSet(this.setCoolingThresholdTemperature.bind(this));

    // --- fan ---
    // Fan speed and swing live on a Fanv2 service, not here. See setupFanService.
    // An accessory cached by an earlier version carries RotationSpeed (and maybe
    // SwingMode) on the HeaterCooler; strip them so the unit does not end up with
    // two competing fan controls.
    this.removeStaleCharacteristic(this.service, this.platform.Characteristic.RotationSpeed);
    this.setupFanService();

    // --- display units ---
    // Upstream never handled this and left it hardwired to Celsius, which is
    // wrong for every non-Apple HomeKit controller (the Home app ignores it and
    // follows the phone's locale, but Eve and others honour it). It is a display
    // preference only — it changes no stored value — so it lives in accessory
    // context and survives restarts.
    this.service.getCharacteristic(this.platform.Characteristic.TemperatureDisplayUnits)
      .onGet(this.getTemperatureDisplayUnits.bind(this))
      .onSet(this.setTemperatureDisplayUnits.bind(this));

    // Note: Polling is now handled at the platform level (centralized site polling)
    // This accessory will receive updates via updateFromZone()

    // If this accessory was cached with a fan-only switch from a previous run,
    // wire up its handlers immediately. applyDeviceProfile() will remove it if
    // the device profile later reports hasModeVent === false.
    const cachedFanSwitch = this.accessory.getServiceById(
      this.platform.Service.Switch,
      'fan-only',
    );
    if (cachedFanSwitch) {
      this.fanOnlyService = cachedFanSwitch;
      this.fanOnlyService.getCharacteristic(this.platform.Characteristic.On)
        .onGet(this.getFanOnlyOn.bind(this))
        .onSet(this.setFanOnlyOn.bind(this));
    }

    // Same for a cached dry switch (see setupDrySwitch / hasModeDry).
    const cachedDrySwitch = this.accessory.getServiceById(
      this.platform.Service.Switch,
      'dry',
    );
    if (cachedDrySwitch) {
      this.dryService = cachedDrySwitch;
      this.dryService.getCharacteristic(this.platform.Characteristic.On)
        .onGet(this.getDryOn.bind(this))
        .onSet(this.setDryOn.bind(this));
    }

    // Cached Slats and Humidity services need their handlers re-bound now too.
    // Both are normally created from an async event (the device profile / the
    // first humidity reading); without this, a restart leaves the cached service
    // present in HomeKit but answering reads with HAP defaults until that event
    // arrives. setupSlatsService/setupHumidityService both adopt an existing
    // service, so this is just wiring them earlier.
    if (this.accessory.getService(this.platform.Service.Slats)) {
      this.setupSlatsService();
    }
    const cachedHumidity = this.accessory.getService(this.platform.Service.HumiditySensor);
    if (cachedHumidity) {
      if (this.platform.kumoConfig.showHumiditySensor === false) {
        // Opted out since the last run — drop the cached service so the tile stops
        // being dominated by the humidity reading.
        this.accessory.removeService(cachedHumidity);
      } else {
        this.hasHumiditySensor = true;
        this.setupHumidityService();
      }
    }

    // Register for streaming updates
    this.kumoAPI.subscribeToDevice(this.deviceSerial, this.handleStreamingUpdate.bind(this));
    this.platform.log.debug(`Registered streaming callback for ${this.deviceSerial}`);

    // Register for profile updates (setpoint limits)
    this.kumoAPI.onDeviceProfileUpdate((serial, profile) => {
      if (serial === this.deviceSerial) {
        this.applyDeviceProfile(profile);
      }
    });

    // Register for paired-wireless-sensor readings. `sensor_update` is broadcast
    // for every sensor on the account, so filter on deviceSerial exactly as the
    // profile subscription above does. An event without a deviceSerial matches
    // nothing and is therefore ignored rather than crashing the handler.
    //
    // Guarded on the method existing for the same reason linkSecondaryService is:
    // this runs during construction, where a throw takes out the whole accessory,
    // and a KumoAPI built before sensor_update existed does not carry it.
    if (typeof this.kumoAPI.onSensorUpdate === 'function') {
      this.kumoAPI.onSensorUpdate((reading: SensorReading) => {
        if (reading && reading.deviceSerial === this.deviceSerial) {
          this.handleSensorUpdate(reading);
        }
      });
    }

    this.setupEveHistory();
  }

  /**
   * Eve temperature history (src/eve-history.ts). Guarded three ways, all
   * load-bearing:
   *
   *  - `eveHistory: false` opts out. Default ON — history is only useful if it
   *    was already being collected when someone first looks, and the service is
   *    invisible to the Apple Home app, so the cost of the default is one small
   *    file per unit and a 10-minute timer.
   *  - The api-shape check keeps every test harness working: the fakes supply
   *    `api: { updatePlatformAccessories }` with no `hap` and no `user`, and a
   *    string-keyed fake Service map that real hap subclasses cannot join.
   *  - The try/catch is the platform-constructor rule (CLAUDE.md): this runs
   *    during construction, nothing above catches, and a plugin must be idle or
   *    fatal — never fatal over a temperature graph.
   */
  private setupEveHistory(): void {
    if (this.platform.kumoConfig.eveHistory === false) {
      return;
    }
    const api = this.platform.api as unknown as {
      hap?: unknown;
      user?: { storagePath?: () => string };
    };
    if (!api?.hap || typeof api.user?.storagePath !== 'function') {
      return;
    }
    try {
      const filePath = join(api.user.storagePath(), 'kumo-eve-history', `${this.deviceSerial}.json`);
      const store = new EveHistoryStore({ filePath, log: this.platform.log });
      store.load();
      attachEveHistory(api.hap as never, this.accessory, store);
      this.eveFeed = new EveHistoryFeed(store);
      this.eveFeed.start();
      this.platform.log.debug(
        `[EVE] ${this.accessory.displayName}: history on (${store.size} entries carried over)`,
      );
    } catch (e) {
      this.platform.log.warn(
        `[EVE] ${this.accessory.displayName}: history disabled — ${(e as Error).message}`,
      );
    }
  }

  /**
   * Apply one paired-wireless-sensor reading.
   *
   * Telemetry ONLY. It never touches power, operationMode or the setpoints, and it
   * deliberately does not fire the status listeners: the mirror is driven by
   * *commanded* state (see mirror.ts's signature), and a room warming up by a
   * tenth of a degree is not a command. Feeding it there would push the source
   * unit's full state onto every mirror target every time the sensor breathed.
   */
  private handleSensorUpdate(reading: SensorReading): void {
    const temperature = reading.temperature;
    const humidity = reading.humidity;
    const battery = reading.battery;

    if (typeof temperature === 'number' && !isNaN(temperature)) {
      this.sensorTemp = temperature;
      this.sensorReadingTs = Date.now();
      if (this.currentStatus) {
        this.currentStatus.roomTemp = temperature;
      }
      this.service.updateCharacteristic(
        this.platform.Characteristic.CurrentTemperature,
        temperature,
      );
      this.platform.log.debug(
        `[SENSOR] ${this.accessory.displayName}: ${temperature}°C ` +
        `(${cToF(temperature).toFixed(2)}°F) from the paired wireless sensor`,
      );
    }

    if (typeof humidity === 'number' && !isNaN(humidity)) {
      this.sensorHumidity = humidity;
      this.sensorReadingTs = Date.now();
      if (this.currentStatus) {
        this.currentStatus.humidity = humidity;
      }
      // Same latch and config gate the poll path uses: opting out of the humidity
      // service must not be undone by the sensor arriving from a different event.
      if (this.platform.kumoConfig.showHumiditySensor !== false) {
        if (!this.hasHumiditySensor) {
          this.hasHumiditySensor = true;
          this.setupHumidityService();
        }
        this.humidityService?.updateCharacteristic(
          this.platform.Characteristic.CurrentRelativeHumidity,
          humidity,
        );
      }
    }

    if (typeof battery === 'number' && !isNaN(battery)) {
      if (this.currentStatus) {
        this.currentStatus.sensorBattery = battery;
      }
      this.updateSensorBattery(battery);
    }
  }

  /** True while the paired sensor is the authoritative temperature/humidity source. */
  private sensorReadingFresh(): boolean {
    return this.sensorReadingTs > 0 &&
      (Date.now() - this.sensorReadingTs) < this.SENSOR_AUTHORITATIVE_MS;
  }

  /**
   * The paired sensor's battery, as its own Battery service.
   *
   * Created lazily on the first reading that actually carries a battery value, so
   * a unit with no paired sensor (the Garage) never grows the service. Follows the
   * lazy-create pattern of setupHumidityService: adopt a cached service if there
   * is one, publish the structure change only when the service is genuinely new.
   *
   * WHY THIS IS WORTH A SERVICE: three of the four units regulate FROM the
   * wireless sensor, so a dead sensor battery silently moves the control point
   * from the wall back to the unit at the ceiling — the unit keeps working, just
   * against a temperature several degrees off the one the room is at. Nothing else
   * surfaces that.
   *
   * Note the accessory itself is mains powered; this battery belongs to the
   * sensor, not the heat pump. HomeKit has no way to say that, so Apple Home will
   * label the low-battery warning with the ACCESSORY's name ("Bedroom has a low
   * battery"), which is why the service is named for the sensor.
   *
   * WHAT IS SHOWN IS A MEDIAN, not the latest reading. The figure is a coin cell's
   * voltage turned into a percentage, in coarse steps, and it sags while the sensor
   * transmits: thirty reads of a real PAC-USWHS003-TH-1 half a minute apart gave
   * 88 twenty-eight times and 80 twice, in isolated dips. Shown raw, the Home app
   * flickers between them — harmless at 88, but at the 20 % threshold it would
   * raise and drop the low-battery warning. The median of the last
   * BATTERY_SMOOTHING_WINDOW readings ignores an isolated dip and still follows a
   * real decline once most of the window agrees. With an even number of readings
   * (only while the window fills) the upper one of the middle pair is taken, so
   * what is shown is always a value the sensor actually reported.
   */
  private updateSensorBattery(percent: number): void {
    const C = this.platform.Characteristic;
    // BatteryLevel is a uint8 percentage. The value comes off the cloud or off the
    // adapter's sensor leaf — either way from outside — so clamp and round it here
    // rather than handing HAP something it will reject.
    const reading = Math.max(0, Math.min(100, Math.round(percent)));
    this.batteryReadings.push(reading);
    if (this.batteryReadings.length > this.BATTERY_SMOOTHING_WINDOW) {
      this.batteryReadings.shift();
    }
    const sorted = [...this.batteryReadings].sort((a, b) => a - b);
    const level = sorted[Math.floor(sorted.length / 2)];

    if (!this.batteryService) {
      const existing = this.accessory.getService(this.platform.Service.Battery);
      const name = `${this.accessory.context.device.displayName} Sensor Battery`;
      this.batteryService =
        existing || this.accessory.addService(this.platform.Service.Battery, name);
      this.batteryService.setCharacteristic(C.Name, name);
      // Verified against hap-nodejs ServiceDefinitions: Battery requires
      // StatusLowBattery and optionally allows BatteryLevel, ChargingState and
      // Name. Nothing else goes on it — an out-of-set characteristic makes
      // Homebridge log a warning on every start, which is exactly what
      // ConfiguredName on Fanv2 did.
      this.batteryService.setCharacteristic(C.ChargingState, C.ChargingState.NOT_CHARGEABLE);
      this.linkSecondaryService(this.batteryService);
      if (!existing) {
        this.publishStructureChange();
      }
      this.platform.log.debug(`Added sensor Battery service for ${this.accessory.displayName}`);
    }

    this.batteryService.updateCharacteristic(C.BatteryLevel, level);
    this.batteryService.updateCharacteristic(
      C.StatusLowBattery,
      level < this.LOW_BATTERY_PCT
        ? C.StatusLowBattery.BATTERY_LEVEL_LOW
        : C.StatusLowBattery.BATTERY_LEVEL_NORMAL,
    );
  }

  private applyDeviceProfile(profile: DeviceProfile): void {
    this.deviceProfile = profile;

    // Each threshold gets the range of the mode it actually drives, rather than
    // the union across all three modes. Upstream applied one min/max collapsed
    // with Math.min/Math.max to every setpoint characteristic, so in COOL the
    // Home app would happily offer a value from the HEAT range and the unit
    // answered with an invalidSpCoolRange 400. On HeaterCooler each threshold IS
    // the setpoint for its own mode, so the correct bound is per-characteristic.
    // In AUTO both handles are live, so widen each to cover the auto range too.
    //
    // These bounds are NOT ours to widen, and the recurring "why can't I set 55°F"
    // question has no answer in this code. They are installer settings stored in the
    // unit (MHK2 Function Code 181, or an installer's service tool), reported to us
    // read-only via profile_update. The cloud enforces them independently: a write
    // outside the range comes back 400 with `{"commands":["invalidSpHeatRange"]}`.
    // There is no cloud endpoint that changes them — /devices/{serial}/profile is
    // read-only and rejects PUT/PATCH/POST, and no installer-level auth exists on the
    // v3 API (verified 2025-12-25 against /installer/login, /admin/login,
    // /technician/login, /devices/{serial}/settings and a role/userType/installerPin
    // login variant sweep; all 404 or ignored). Clamping to the profile is the whole
    // of what a client can do.
    //
    // The user's own caps (userMaxHeatSetPoint / userMinCoolSetPoint) narrow these
    // further, and they reach this through setpointRange so the range published here
    // and the range the writer quantizes and clamps against cannot disagree.
    const { min: heatMin, max: heatMax } = this.setpointRange('spHeat');
    const { min: coolMin, max: coolMax } = this.setpointRange('spCool');

    this.service.getCharacteristic(this.platform.Characteristic.HeatingThresholdTemperature)
      .setProps({ minValue: heatMin, maxValue: heatMax, minStep: 0.1 });
    this.service.getCharacteristic(this.platform.Characteristic.CoolingThresholdTemperature)
      .setProps({ minValue: coolMin, maxValue: coolMax, minStep: 0.1 });

    this.platform.log.info(
      `${this.accessory.displayName}: setpoint range heat ${heatMin}-${heatMax}°C ` +
      `(${cToF(heatMin).toFixed(0)}-${cToF(heatMax).toFixed(0)}°F), ` +
      `cool ${coolMin}-${coolMax}°C (${cToF(coolMin).toFixed(0)}-${cToF(coolMax).toFixed(0)}°F)`,
    );

    // Restrict the mode picker to what the unit can actually do. A cooling-only
    // unit offering HEAT in the Home app just produces a command it rejects.
    const T = this.platform.Characteristic.TargetHeaterCoolerState;
    const modes: number[] = [T.COOL];
    if (profile.hasModeHeat) {
      modes.unshift(T.HEAT);
      // AUTO needs both directions to mean anything — and can be turned off on its
      // own by the adapter's autoModePrevention (see DeviceProfile.hasModeAuto).
      if (profile.hasModeAuto !== false) {
        modes.unshift(T.AUTO);
      }
    }
    this.service.getCharacteristic(T).setProps({ validValues: modes });

    // Swing lives on the main tile when the unit supports it.
    if (profile.hasFanSpeedAuto && !this.targetFanStateRegistered && this.fanService) {
      this.fanService.getCharacteristic(this.platform.Characteristic.TargetFanState)
        .onGet(this.getTargetFanState.bind(this))
        .onSet(this.setTargetFanState.bind(this));
      this.targetFanStateRegistered = true;
      // Arrives from the async profile event, so it needs a re-publish to reach
      // HomeKit — same as the switches and Slats.
      this.publishStructureChange();
    }

    if (profile.hasVaneSwing && !this.swingModeRegistered) {
      const C = this.platform.Characteristic;
      // SwingMode stays on the HeaterCooler, NOT the fan service, and this is not
      // a stylistic choice. Apple Home collapses an accessory's services into one
      // tile by default, and in that collapsed state it renders the fan's speed
      // but NOT its Oscillate toggle (first-hand:
      // cbrandlehner/homebridge-daikin-local#346, corroborated by
      // mp-consulting/homebridge-daikin-cloud). Swing on the fan service is
      // therefore invisible unless the user has opted into "Show as Separate
      // Tiles" — and with the Slats service off by default, that would leave vane
      // control unreachable in the Home app on a default install.
      // Home Assistant's own HeaterCooler migration (core#148231) moves only
      // RotationSpeed and keeps swing on the climate service for the same reason.
      this.service.getCharacteristic(C.SwingMode)
        .onGet(this.getSwingMode.bind(this))
        .onSet(this.setSwingMode.bind(this));
      this.swingModeRegistered = true;
      // Strip a SwingMode left on the fan service by the version that moved it.
      if (this.fanService) {
        this.removeStaleCharacteristic(this.fanService, C.SwingMode);
      }
      // The profile arrives via an async streaming event, after this accessory has
      // already been published. Adding a characteristic now is invisible to HomeKit
      // (and never persisted to the cache) unless the accessory is re-published —
      // same reason setupFanOnlySwitch/setupDrySwitch call this.
      this.publishStructureChange();
    }

    // Discrete vane positions, opt-IN via config (default off). Apple Home files
    // Slats under window coverings, so on by default it pollutes the blinds
    // grouping of any home that has real shades. See KumoConfig.exposeVaneSlat.
    const wantSlats = this.platform.kumoConfig.exposeVaneSlat === true;
    if (profile.hasVaneDir && wantSlats) {
      this.setupSlatsService();
    } else {
      this.removeSlatsService();
    }

    // Add / remove the fan-only switch based on device capability AND config.
    // Fan speed now lives on the HeaterCooler tile, so this switch is only for
    // fan-ONLY mode (no heating or cooling) and is off by default.
    if (profile.hasModeVent && this.wantsModeSwitch('showFanOnlySwitch')) {
      this.setupFanOnlySwitch();
    } else {
      if (profile.hasModeVent) {
        this.noteModeUnreachable('vent (fan-only)', 'showFanOnlySwitch');
      }
      this.removeFanOnlySwitch();
    }

    // Add / remove the dry switch based on device capability AND config.
    // HeaterCooler has no dehumidify mode either, so dry stays a Switch — but
    // it is opt-in now rather than automatic.
    if (profile.hasModeDry && this.wantsModeSwitch('showDrySwitch')) {
      this.setupDrySwitch();
    } else {
      if (profile.hasModeDry) {
        this.noteModeUnreachable('dry (dehumidify)', 'showDrySwitch');
      }
      this.removeDrySwitch();
    }
  }

  /**
   * Whether a capability Switch tile (Dry / Fan-only) is wanted.
   *
   * The display option decides, and an explicit value wins either way. Where it is
   * absent, local-only mode answers yes — the one place where the capability is
   * DECLARED rather than discovered. There, `hasModeDry`/`hasModeVent` reaching
   * this point at all means the user hand-wrote it in that unit's `localDevices`
   * entry (both default to false), and the tile is the only thing the flag gates,
   * since HeaterCooler has no dehumidify or fan-only state. Requiring a second,
   * platform-level opt-in on top of that per-unit declaration made the declaration
   * inert: the worked local-only config declares both modes and, before this,
   * reached neither.
   *
   * On the cloud path the capability comes from the profile of every unit that has
   * it, which is why the tiles stay opt-in there: they were automatic once and
   * cluttered the Home app of everyone whose units merely supported dry.
   */
  private wantsModeSwitch(option: 'showDrySwitch' | 'showFanOnlySwitch'): boolean {
    const configured = this.platform.kumoConfig[option];
    if (configured !== undefined) {
      return configured === true;
    }
    return !!this.platform.kumoConfig.localOnly;
  }

  /**
   * Say once that a mode the unit supports cannot be reached from HomeKit.
   *
   * Local-only only, and deliberately: there the capability is something the user
   * hand-wrote for this unit, so a display option cancelling it is worth one line.
   * On the cloud path the capability is discovered for every unit that has one, and
   * the tiles have been opt-in since 2.0.0 — saying this for each of them on every
   * restart would be unsolicited advice, not information.
   */
  private noteModeUnreachable(mode: string, option: string): void {
    if (!this.platform.kumoConfig.localOnly || this.modeTileNoticed.has(option)) {
      return;
    }
    this.modeTileNoticed.add(option);
    this.platform.log.info(
      `${this.accessory.displayName}: supports ${mode}, but "${option}" is off, and `
      + 'HeaterCooler has no state for that mode — so it cannot be selected from HomeKit. '
      + `Set "${option}": true to get the switch.`,
    );
  }

  /**
   * Re-publish this accessory to the bridge. REQUIRED after adding or removing a
   * service or characteristic at runtime: the accessory was already published to
   * HomeKit during discovery, so structural changes that happen later (a
   * capability switch, the humidity characteristic, the filter service) never
   * reach the Home app — or get persisted to the cache — without this call.
   */
  private publishStructureChange(): void {
    this.platform.api.updatePlatformAccessories([this.accessory]);
  }

  private setupFanOnlySwitch(): void {
    if (this.fanOnlyService) {
      return;
    }

    const existing = this.accessory.getServiceById(this.platform.Service.Switch, 'fan-only');
    const displayName = this.accessory.context.device.displayName;
    const switchName = `${displayName} Fan`;

    this.fanOnlyService =
      existing ||
      this.accessory.addService(this.platform.Service.Switch, switchName, 'fan-only');

    this.fanOnlyService.setCharacteristic(this.platform.Characteristic.Name, switchName);
    this.fanOnlyService.setCharacteristic(this.platform.Characteristic.ConfiguredName, switchName);

    this.fanOnlyService.getCharacteristic(this.platform.Characteristic.On)
      .onGet(this.getFanOnlyOn.bind(this))
      .onSet(this.setFanOnlyOn.bind(this));

    // Reflect current state immediately if we already have a status
    this.fanOnlyService.updateCharacteristic(
      this.platform.Characteristic.On,
      this.isFanOnlyActive(this.currentStatus),
    );

    // The profile arrives via an async streaming event, after the accessory
    // has already been published to the bridge. A service added now is invisible
    // to HomeKit (and not persisted) unless we re-publish the accessory.
    if (!existing) {
      this.publishStructureChange();
    }

    this.platform.log.debug(`Added Fan-Only switch for ${this.accessory.displayName}`);
  }

  private removeFanOnlySwitch(): void {
    const existing = this.accessory.getServiceById(this.platform.Service.Switch, 'fan-only');
    if (existing) {
      this.accessory.removeService(existing);
      this.publishStructureChange();
      this.platform.log.debug(
        `Removed Fan-Only switch for ${this.accessory.displayName} (device reports no vent mode support)`,
      );
    }
    this.fanOnlyService = null;
  }

  private isFanOnlyActive(status: DeviceStatus | null): boolean {
    if (!status) {
      return false;
    }
    return status.power === 1 && status.operationMode === 'vent';
  }

  async getFanOnlyOn(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    return this.isFanOnlyActive(this.currentStatus);
  }

  async setFanOnlyOn(value: CharacteristicValue): Promise<void> {
    const on = value as boolean;
    const operationMode: 'vent' | 'off' = on ? 'vent' : 'off';
    const power: 0 | 1 = on ? 1 : 0;

    this.platform.log.info(
      `[FAN ONLY] ${this.accessory.displayName}: HomeKit sent ${on ? 'ON' : 'OFF'}`,
    );

    // Same guard as setTargetHeaterCoolerState, and checked before noteModeIntent
    // for the same reason: an ON trailing an off in one scene burst revives the
    // unit, and noteModeIntent would clear the window for everything behind it.
    // Ported from upstream 86ec5e2.
    if (on && this.offInFlight()) {
      this.platform.log.debug(
        `[FAN ONLY] ${this.accessory.displayName}: an off is in flight — not sending vent`,
      );
      setTimeout(() => {
        this.fanOnlyService?.updateCharacteristic(
          this.platform.Characteristic.On,
          this.isFanOnlyActive(this.currentStatus),
        );
      }, 100);
      return;
    }

    this.noteModeIntent(operationMode);
    const settle = on ? this.trackPowerOn() : () => {};
    if (on) {
      this.modeWriteAt = Date.now();
    }
    try {
      const success = await this.sendDeviceCommand({ operationMode, power });

      if (!success) {
        this.platform.log.error(
          `[FAN ONLY] ${this.accessory.displayName}: Failed to set fan-only ${on ? 'ON' : 'OFF'}`,
        );
        // Revert the switch to the actual device state
        setTimeout(() => {
          this.fanOnlyService?.updateCharacteristic(
            this.platform.Characteristic.On,
            this.isFanOnlyActive(this.currentStatus),
          );
        }, 100);
        this.failIfNothingToRevert(`setting fan-only ${on ? 'ON' : 'OFF'}`);
        return;
      }

      this.platform.log.info(`[FAN ONLY] ${this.accessory.displayName}: Command accepted by API`);

      // Optimistic local-state update so the thermostat tile reflects the change
      // immediately, and so the Target state matches what the next poll will report —
      // vent now maps to COOL, not OFF (same rationale as dry above).
      if (this.currentStatus) {
        this.currentStatus.operationMode = operationMode;
        this.currentStatus.power = on ? 1 : 0;
        this.refreshClimateCharacteristics();
      }

      // Fan-only and dry are mutually exclusive — engaging fan-only means the
      // unit is no longer dehumidifying, so flip the dry switch off optimistically.
      if (this.dryService) {
        this.dryService.updateCharacteristic(this.platform.Characteristic.On, false);
      }

      // Mirror a HomeKit-driven fan-only toggle to any followers immediately.
      this.notifyStatusListeners();
    } finally {
      settle();
    }
  }

  private setupDrySwitch(): void {
    if (this.dryService) {
      return;
    }

    const existing = this.accessory.getServiceById(this.platform.Service.Switch, 'dry');
    const displayName = this.accessory.context.device.displayName;
    const switchName = `${displayName} Dry`;

    this.dryService =
      existing ||
      this.accessory.addService(this.platform.Service.Switch, switchName, 'dry');

    this.dryService.setCharacteristic(this.platform.Characteristic.Name, switchName);
    this.dryService.setCharacteristic(this.platform.Characteristic.ConfiguredName, switchName);

    this.dryService.getCharacteristic(this.platform.Characteristic.On)
      .onGet(this.getDryOn.bind(this))
      .onSet(this.setDryOn.bind(this));

    // Reflect current state immediately if we already have a status
    this.dryService.updateCharacteristic(
      this.platform.Characteristic.On,
      this.isDryActive(this.currentStatus),
    );

    // The profile arrives via an async streaming event, after the accessory
    // has already been published to the bridge. A service added now is invisible
    // to HomeKit (and not persisted) unless we re-publish the accessory.
    if (!existing) {
      this.publishStructureChange();
    }

    this.platform.log.debug(`Added Dry switch for ${this.accessory.displayName}`);
  }

  private removeDrySwitch(): void {
    const existing = this.accessory.getServiceById(this.platform.Service.Switch, 'dry');
    if (existing) {
      this.accessory.removeService(existing);
      this.publishStructureChange();
      this.platform.log.debug(
        `Removed Dry switch for ${this.accessory.displayName} (device reports no dry mode support)`,
      );
    }
    this.dryService = null;
  }

  private isDryActive(status: DeviceStatus | null): boolean {
    if (!status) {
      return false;
    }
    return status.power === 1 && status.operationMode === 'dry';
  }

  async getDryOn(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    return this.isDryActive(this.currentStatus);
  }

  async setDryOn(value: CharacteristicValue): Promise<void> {
    const on = value as boolean;
    const operationMode: 'dry' | 'off' = on ? 'dry' : 'off';
    const power: 0 | 1 = on ? 1 : 0;

    this.platform.log.info(
      `[DRY] ${this.accessory.displayName}: HomeKit sent ${on ? 'ON' : 'OFF'}`,
    );

    // Same guard as setTargetHeaterCoolerState, and checked before noteModeIntent
    // for the same reason: an ON trailing an off in one scene burst revives the
    // unit, and noteModeIntent would clear the window for everything behind it.
    // Ported from upstream 86ec5e2.
    if (on && this.offInFlight()) {
      this.platform.log.debug(
        `[DRY] ${this.accessory.displayName}: an off is in flight — not sending dry`,
      );
      setTimeout(() => {
        this.dryService?.updateCharacteristic(
          this.platform.Characteristic.On,
          this.isDryActive(this.currentStatus),
        );
      }, 100);
      return;
    }

    this.noteModeIntent(operationMode);
    const settle = on ? this.trackPowerOn() : () => {};
    if (on) {
      this.modeWriteAt = Date.now();
    }
    try {
      const success = await this.sendDeviceCommand({ operationMode, power });

      if (!success) {
        this.platform.log.error(
          `[DRY] ${this.accessory.displayName}: Failed to set dry ${on ? 'ON' : 'OFF'}`,
        );
        // Revert the switch to the actual device state
        setTimeout(() => {
          this.dryService?.updateCharacteristic(
            this.platform.Characteristic.On,
            this.isDryActive(this.currentStatus),
          );
        }, 100);
        this.failIfNothingToRevert(`setting dry ${on ? 'ON' : 'OFF'}`);
        return;
      }

      this.platform.log.info(`[DRY] ${this.accessory.displayName}: Command accepted by API`);

      // Optimistic local-state update so the thermostat tile reflects the change
      // immediately, and (critically) so the Target state matches what the next poll
      // will report — dry now maps to COOL, not OFF. Leaving Target at OFF here would
      // let an off-automation firing before the next poll be suppressed again.
      if (this.currentStatus) {
        this.currentStatus.operationMode = operationMode;
        this.currentStatus.power = on ? 1 : 0;
        this.refreshClimateCharacteristics();
      }

      // Fan-only and dry are mutually exclusive — engaging dry means the unit is
      // no longer fan-only, so flip the fan switch off optimistically.
      if (this.fanOnlyService) {
        this.fanOnlyService.updateCharacteristic(this.platform.Characteristic.On, false);
      }

      // Mirror a HomeKit-driven dry toggle to any followers immediately.
      this.notifyStatusListeners();
    } finally {
      settle();
    }
  }

  private updateFilterMaintenance(filterDirty: boolean): void {
    if (!this.filterMaintenanceService) {
      this.filterMaintenanceService =
        this.accessory.getService(this.platform.Service.FilterMaintenance) ||
        this.accessory.addService(this.platform.Service.FilterMaintenance);
      this.linkSecondaryService(this.filterMaintenanceService);
      this.publishStructureChange();
      this.platform.log.debug(`Added FilterMaintenance service for ${this.accessory.displayName}`);
    }

    this.filterMaintenanceService.updateCharacteristic(
      this.platform.Characteristic.FilterChangeIndication,
      filterDirty
        ? this.platform.Characteristic.FilterChangeIndication.CHANGE_FILTER
        : this.platform.Characteristic.FilterChangeIndication.FILTER_OK,
    );
  }

  // Handle streaming updates
  private handleStreamingUpdate(deviceSerial: string, data: Partial<DeviceStatus>) {
    // Validate that we have essential data before processing
    if (data.roomTemp === undefined || data.roomTemp === null) {
      this.platform.log.debug(`Streaming update for ${deviceSerial} missing essential data, skipping`);
      return;
    }

    const updateTimestamp = Date.now();

    this.platform.log.debug(`Streaming update received for ${deviceSerial}: temp=${data.roomTemp}, mode=${data.operationMode}, power=${data.power}`);

    // Convert streaming data format to zone format for processing
    const zoneUpdate: Partial<Zone> = {
      adapter: {
        id: data.id || '',
        deviceSerial: deviceSerial,
        roomTemp: data.roomTemp!,
        spHeat: data.spHeat!,
        spCool: data.spCool!,
        spAuto: data.spAuto || null,
        humidity: data.humidity ?? null,
        power: data.power!,
        operationMode: data.operationMode!,
        // The unit's own memory of the mode it was last on in (docs/protocol.md).
        // Only device_update carries it; it seeds the power-on mode, see
        // lastActiveMode. The LAN status has no such field.
        previousOperationMode:
          (data as { previousOperationMode?: string }).previousOperationMode || data.operationMode!,
        fanSpeed: data.fanSpeed || 'auto',
        airDirection: data.airDirection || 'auto',
        connected: true,
        isSimulator: false,
        hasSensor: data.humidity !== null && data.humidity !== undefined,
        hasMhk2: false,
        scheduleOwner: 'adapter',
        scheduleHoldEndTime: 0,
        rssi: data.rssi,
      },
    } as Zone;

    // Use existing update processing logic
    this.processZoneUpdate(zoneUpdate as Zone, 'streaming', updateTimestamp);

    // Extract extended fields only available from streaming (not in Zone format)
    if (this.currentStatus) {
      this.currentStatus.modelNumber = (data as any).modelNumber;
      this.currentStatus.connected = (data as any).connected;
      const displayConfig = (data as any).displayConfig;
      if (displayConfig) {
        this.currentStatus.filterDirty = displayConfig.filter === true;
        this.currentStatus.defrost = displayConfig.defrost === true;
        this.currentStatus.standby = displayConfig.standby === true;
      }

      // Set model number once on AccessoryInformation
      if (!this.modelNumberSet && this.currentStatus.modelNumber) {
        this.accessory.getService(this.platform.Service.AccessoryInformation)!
          .setCharacteristic(this.platform.Characteristic.Model, this.currentStatus.modelNumber);
        this.modelNumberSet = true;
        this.platform.log.info(`${this.accessory.displayName}: Model ${this.currentStatus.modelNumber}`);
      }

      // Update filter maintenance service
      this.updateFilterMaintenance(this.currentStatus.filterDirty ?? false);
    }
  }

  /**
   * Register a listener fired whenever this accessory's state changes. Used by the
   * MirrorController to follow a source unit. The listener receives the live
   * currentStatus; treat it as read-only.
   */
  public onStatusUpdate(listener: (status: DeviceStatus) => void): void {
    this.statusListeners.push(listener);
  }

  private notifyStatusListeners(): void {
    if (!this.currentStatus || this.statusListeners.length === 0) {
      return;
    }
    const snapshot = this.currentStatus;
    for (const listener of this.statusListeners) {
      try {
        listener(snapshot);
      } catch (err) {
        this.platform.log.error('Status listener error:', err);
      }
    }
  }

  // Getter methods for platform to access private properties
  public getSiteId(): string {
    return this.siteId;
  }

  /** The name the user sees, for platform log lines about this unit. */
  public getDisplayName(): string {
    return this.accessory.displayName;
  }

  public getDeviceSerial(): string {
    return this.deviceSerial;
  }

  // Called by platform when new zone data is available
  public updateFromZone(zone: Zone) {
    const updateTimestamp = Date.now();
    this.processZoneUpdate(zone, 'polling', updateTimestamp);
  }

  /**
   * Called by the platform's local poller with a locally-read status.
   * Humidity is not in the local `indoorUnit.status`, but LocalKumoClient now
   * fetches it from the unit's paired sensor (or an MHK2) in the same poll, so a
   * local read usually carries one. Fall back to the last streaming value when it
   * does not, rather than wiping it — a unit with no sensor has no local source.
   *
   * This matters under local control specifically: cloud updates are dropped for
   * LOCAL_AUTHORITATIVE_MS after every local read, so a cloud-only humidity would
   * go stale or never arrive at all on a locally-polled unit.
   */
  public updateFromLocal(status: Partial<DeviceStatus>) {
    if (status.roomTemp === undefined || status.roomTemp === null) {
      return;
    }
    const updateTimestamp = Date.now();
    const zoneUpdate: Partial<Zone> = {
      id: this.currentStatus?.id || '',
      adapter: {
        id: this.currentStatus?.id || '',
        deviceSerial: this.deviceSerial,
        roomTemp: status.roomTemp!,
        spHeat: status.spHeat!,
        spCool: status.spCool!,
        spAuto: status.spAuto ?? null,
        humidity: status.humidity ?? this.currentStatus?.humidity ?? null,
        power: status.power!,
        operationMode: status.operationMode!,
        previousOperationMode: status.operationMode!,
        fanSpeed: status.fanSpeed || 'auto',
        airDirection: status.airDirection || 'auto',
        connected: true,
        isSimulator: false,
        hasSensor: (status.humidity ?? this.currentStatus?.humidity) !== null &&
          (status.humidity ?? this.currentStatus?.humidity) !== undefined,
        hasMhk2: false,
        scheduleOwner: 'adapter',
        scheduleHoldEndTime: 0,
      },
    } as Zone;

    this.processZoneUpdate(zoneUpdate as Zone, 'local', updateTimestamp);

    // Filter / defrost / standby come straight from the local status.
    if (this.currentStatus) {
      if (status.filterDirty !== undefined) {
        this.currentStatus.filterDirty = status.filterDirty;
      }
      if (status.defrost !== undefined) {
        this.currentStatus.defrost = status.defrost;
      }
      if (status.standby !== undefined) {
        this.currentStatus.standby = status.standby;
      }
      this.updateFilterMaintenance(this.currentStatus.filterDirty ?? false);
    }

    // The paired sensor's battery, read from the adapter's own sensor leaf. Under
    // cloudRegion "ca" and localOnly this is the ONLY way it can arrive: the cloud
    // event that carries it elsewhere is part of the v3 machinery those modes never
    // start. Telemetry like the three above, so it lands whatever processZoneUpdate
    // decided about the rest of the update, and through the same lazily-created
    // service the cloud path uses — one tile, whichever transport fed it.
    if (typeof status.sensorBattery === 'number' && Number.isFinite(status.sensorBattery)) {
      if (this.currentStatus) {
        this.currentStatus.sensorBattery = status.sensorBattery;
      }
      this.updateSensorBattery(status.sensorBattery);
    }
  }

  /**
   * Send a control command, preferring the local LAN path when available and
   * falling back to the cloud. A failed local send (timeout/unreachable) also
   * falls back, so a flaky adapter never blocks control.
   *
   * EXCEPT in local-only mode, where there is no cloud to fall back to: the
   * fallback used to fire on every hiccup of a transport that fails routinely
   * (the adapter tolerates about one concurrent connection), turning a stutter
   * into a POST /v3/login with credentials that do not exist. Returning false
   * instead surfaces the failure to HomeKit, where each setter already reverts
   * the characteristic to the unit's real state.
   */
  private async sendDeviceCommand(commands: Commands): Promise<boolean> {
    // Truthiness, matching validatePlatformConfig and the normalization the platform
    // constructor applies: `=== true` here was the half of the kill switch that a
    // hand-edited non-boolean `localOnly` could slip past, re-arming this fallback.
    //
    // `cloudRegion: 'ca'` has no cloud fallback either, for a different reason: the
    // v3 API answers those accounts HTTP 500, so a fallback there is not a slower
    // path but a guaranteed failure preceded by a login attempt. Read from the
    // config rather than from the platform's derived flag so a bare platform fake
    // (every accessory test builds one) keeps behaving as before.
    const localOnly = !!this.platform.kumoConfig.localOnly
      || normalizeCloudRegion(this.platform.kumoConfig.cloudRegion) === 'ca';
    const local = this.platform.localClient;
    if (local && local.hasLocal(this.deviceSerial)) {
      const ok = await local.sendCommand(this.deviceSerial, commands);
      if (ok) {
        // A successful local command makes us authoritative for the unit's state:
        // we just set it. Mark it local-authoritative (same window a local poll
        // uses) so the Kumo cloud's ~7-10s lag can't replay the pre-command state
        // and clobber it. Without this, only a local *poll* refreshed the window —
        // so when polling was starved during a command burst, a stale cloud/streaming
        // update could be applied after an `off`, briefly flip the cached state back
        // on, and fire the mirror hook, reviving a mirror target (2026-07-23 skylight
        // regression). Local polls (every localPollInterval) confirm the real state
        // within the window.
        this.lastLocalUpdateTs = Date.now();
        this.platform.log.debug(`[LOCAL] ${this.accessory.displayName}: command sent locally`);
        this.noteLockedCommand(commands);
        return true;
      }
      if (localOnly) {
        this.platform.log.error(
          `[LOCAL] ${this.accessory.displayName}: local command failed and this mode has no ` +
          'cloud fallback — not falling back',
        );
        return false;
      }
      this.platform.log.debug(
        `[LOCAL] ${this.accessory.displayName}: local command failed — falling back to cloud`,
      );
    } else if (localOnly) {
      // Declared in localDevices but with no usable credentials — a config fault,
      // not a transport one, so say so plainly instead of dialling the cloud.
      this.platform.log.error(
        `[LOCAL] ${this.accessory.displayName}: no local credentials for ${this.deviceSerial} ` +
        'and this mode has no cloud fallback — command dropped',
      );
      return false;
    }
    return this.kumoAPI.sendCommand(this.deviceSerial, commands);
  }

  private processZoneUpdate(zone: Zone, source: 'streaming' | 'polling' | 'local', timestamp: number) {
    try {
      // When local control is healthy, it is the authoritative status source: drop
      // cloud (streaming/polling) updates that would clobber fresher local data,
      // since the cloud lags ~7-10s. Once local goes stale (unreachable), cloud
      // updates flow again.
      if (
        source !== 'local' &&
        this.lastLocalUpdateTs > 0 &&
        (Date.now() - this.lastLocalUpdateTs) < this.LOCAL_AUTHORITATIVE_MS
      ) {
        this.platform.log.debug(`[${this.deviceSerial}] Ignoring ${source} update — local is authoritative`);
        return;
      }

      // Prevent old updates from overwriting newer ones
      if (timestamp < this.lastUpdateTimestamp) {
        this.platform.log.debug(
          `[${this.deviceSerial}] Ignoring ${source} update: ` +
          `${this.lastUpdateTimestamp - timestamp}ms older than last ${this.lastUpdateSource} update`
        );
        return;
      }

      this.lastUpdateTimestamp = timestamp;
      const previousSource = this.lastUpdateSource;
      this.lastUpdateSource = source;
      if (source === 'local') {
        this.lastLocalUpdateTs = timestamp;
      }

      if (previousSource !== source && previousSource !== 'none') {
        this.platform.log.debug(`[${this.deviceSerial}] Update source changed: ${previousSource} → ${source}`);
      }

      this.platform.log.debug(`Processing ${source} update for ${this.deviceSerial}`);

      // Validate required fields
      if (zone.adapter.roomTemp === undefined || zone.adapter.roomTemp === null) {
        this.platform.log.error(`Device ${this.deviceSerial} has invalid roomTemp: ${zone.adapter.roomTemp}`);
        // Redacted through the shared field-name walk: this prints a whole vendor
        // payload, and the cloud has served a per-device LAN credential (cryptoSerial)
        // in a sibling payload already.
        this.platform.log.debug('Zone adapter data:', JSON.stringify(redactPayload(zone.adapter)));
        return;
      }

      // A fresh paired-sensor reading outranks this update's temperature and
      // humidity, whichever transport it arrived on. Substituted HERE, before the
      // cache and every characteristic below are written, so the coarse value
      // never lands anywhere: the sensor wins by precedence rather than by
      // winning a race. See SENSOR_AUTHORITATIVE_MS. Everything else in the
      // update — mode, power, setpoints, fan, vane — applies untouched, because a
      // sensor knows nothing about any of it.
      const sensorFresh = this.sensorReadingFresh();
      const effectiveRoomTemp = sensorFresh && this.sensorTemp !== null
        ? this.sensorTemp
        : zone.adapter.roomTemp;
      const effectiveHumidity = sensorFresh && this.sensorHumidity !== null
        ? this.sensorHumidity
        : zone.adapter.humidity;

      // Check if device has a humidity reading and add the sensor service if so.
      // CurrentRelativeHumidity is NOT a valid characteristic on HeaterCooler
      // (it was optional on Thermostat), so humidity needs its own service.
      const hasHumidity = effectiveHumidity !== null && effectiveHumidity !== undefined;
      const wantHumidity = this.platform.kumoConfig.showHumiditySensor !== false;
      if (hasHumidity && wantHumidity && !this.hasHumiditySensor) {
        this.hasHumiditySensor = true;
        this.setupHumidityService();
        this.platform.log.debug(`Added humidity sensor for device ${this.deviceSerial}`);
      }
      // Note: Once humidity is detected, we never remove the characteristic.
      // Streaming updates may intermittently omit humidity data, but that doesn't
      // mean the hardware sensor is gone. Toggling the characteristic destabilizes
      // HomeKit and causes "No Response" errors.

      // Convert adapter data to DeviceStatus format
      const status: DeviceStatus = {
        id: zone.id,
        deviceSerial: zone.adapter.deviceSerial,
        rssi: zone.adapter.rssi || 0,
        power: zone.adapter.power,
        operationMode: zone.adapter.operationMode,
        humidity: effectiveHumidity,
        // The zones payload carries neither fan speed nor vane (they live in the
        // streaming `device_update` and in GET /devices/{serial}); both are optional
        // on Adapter for that reason. Default them exactly as the two streaming
        // paths do. Without this a poll-sourced status held `undefined`, and
        // mirror.ts's signature (`s.fanSpeed || ''`) then differed from the
        // streaming-sourced one ('auto') — so every alternation between the two
        // update sources fired a spurious mirror push.
        fanSpeed: zone.adapter.fanSpeed || 'auto',
        airDirection: zone.adapter.airDirection || 'auto',
        roomTemp: effectiveRoomTemp,
        spCool: zone.adapter.spCool,
        spHeat: zone.adapter.spHeat,
        spAuto: zone.adapter.spAuto,
        // The sensor battery is in no zone/streaming payload — it arrives on
        // sensor_update, or in the local status after this call returns — so carry
        // it across this rebuild of the status object.
        sensorBattery: this.currentStatus?.sensorBattery ?? null,
        // Same shape, three more fields. standby/defrost/filterDirty are in the
        // streaming `displayConfig` and in the local status, but NOT in the
        // /sites/{id}/zones payload, and both of those sources apply them *after*
        // this call returns. Without carrying them the rebuild left them undefined,
        // so mapToCurrentHeaterCoolerState below (which reads `standby === true`)
        // and getCurrentFanState never once reported IDLE for a unit whose
        // compressor was idling — the characteristic was pushed as COOLING/HEATING
        // before the source had a chance to set the flag. Carrying the last known
        // value makes the push at worst one update stale instead of always wrong.
        standby: this.currentStatus?.standby,
        defrost: this.currentStatus?.defrost,
        filterDirty: this.currentStatus?.filterDirty,
      };

      // Keep a setpoint we just wrote over a reading taken while the adapter was
      // still applying it. Only the field written is held, and only briefly: the
      // reconcile remains the authority, so a value the device genuinely clamped
      // still wins a couple of seconds later.
      for (const field of ['spHeat', 'spCool', 'spAuto'] as const) {
        const writtenAt = this.setpointWriteAt.get(field);
        if (writtenAt === undefined) {
          continue;
        }
        if (Date.now() - writtenAt >= this.SETPOINT_POLL_SUPPRESS_MS) {
          this.setpointWriteAt.delete(field);
          continue;
        }
        const ours = this.setpointPending.get(field) ?? this.currentStatus?.[field];
        if (typeof ours === 'number' && status[field] !== ours) {
          this.platform.log.debug(
            `${this.accessory.displayName}: holding ${field}=${ours}°C over the ${source} `
            + `read of ${status[field]}°C — written ${Date.now() - writtenAt}ms ago`,
          );
          status[field] = ours;
        }
      }

      // A usable status from ANY transport ends the outage — the unit is
      // demonstrably talking to us again. Cleared here rather than only in the
      // poller so the flag lifts on the very line that refills the cache; the
      // characteristic pushes below then republish the real state, which is what
      // actually clears No Response in the Home app.
      this.unreachableReason = null;
      this.currentStatus = status;
      this.rememberActiveMode();
      this.seedActiveMode(zone.adapter.previousOperationMode);
      this.hasReceivedValidUpdate = true; // Mark that we've received at least one valid complete update
      // Every transport converges here, so this is the one line that feeds the
      // Eve history — the feed averages per 10-minute interval, so the 15s local
      // poll cadence costs nothing downstream.
      this.eveFeed?.pushSample(status.roomTemp, status.humidity);
      // Both setpoints, not one "target": on HeaterCooler each threshold is the
      // setpoint for its own mode and the band is live in AUTO, so there is no
      // single target temperature to name.
      this.platform.log.debug(`${this.accessory.displayName}: ${status.roomTemp}°C (heat ${status.spHeat}°C / cool ${status.spCool}°C, mode: ${status.operationMode})`);

      // Update all characteristics
      this.refreshClimateCharacteristics();

      // Fan and vane ride along with every status update. Both live on the
      // Fanv2 service now, so they go through their own sync helpers.
      this.syncFanCharacteristics(status.fanSpeed);
      this.syncVaneCharacteristics(status.airDirection);

      // Only update temperature if valid
      if (status.roomTemp !== undefined && status.roomTemp !== null && !isNaN(status.roomTemp)) {
        this.service.updateCharacteristic(
          this.platform.Characteristic.CurrentTemperature,
          status.roomTemp,
        );
      }

      // HeaterCooler has no single TargetTemperature; the two thresholds below
      // carry the setpoints in every mode.

      // Keep the AUTO-mode threshold characteristics in sync with the live band.
      // The Home app only surfaces these in AUTO; refreshing them in any mode is
      // harmless (each is independent within its own min/max props, so a unit
      // sitting in heat/cool with an inverted spHeat>spCool pair never trips a
      // HomeKit constraint — the values just aren't shown until AUTO is selected).
      if (status.spHeat !== undefined && status.spHeat !== null && !isNaN(status.spHeat)) {
        this.service.updateCharacteristic(
          this.platform.Characteristic.HeatingThresholdTemperature,
          status.spHeat,
        );
      }
      if (status.spCool !== undefined && status.spCool !== null && !isNaN(status.spCool)) {
        this.service.updateCharacteristic(
          this.platform.Characteristic.CoolingThresholdTemperature,
          status.spCool,
        );
      }

      // Only update humidity if the device has a humidity sensor
      if (this.hasHumiditySensor && status.humidity !== null) {
        this.humidityService?.updateCharacteristic(
          this.platform.Characteristic.CurrentRelativeHumidity,
          status.humidity,
        );
      }

      // Keep the fan-only switch in sync with the underlying device mode
      if (this.fanOnlyService) {
        this.fanOnlyService.updateCharacteristic(
          this.platform.Characteristic.On,
          this.isFanOnlyActive(status),
        );
      }

      // Keep the dry switch in sync with the underlying device mode
      if (this.dryService) {
        this.dryService.updateCharacteristic(
          this.platform.Characteristic.On,
          this.isDryActive(status),
        );
      }

      // Notify mirror listeners — this only runs on an applied update (early
      // returns above skip it), so a dropped/stale update never mirrors.
      this.notifyStatusListeners();
    } catch (error) {
      this.platform.log.error('Error updating device status:', error);
    }
  }

  /** On/off. HeaterCooler splits this out from the mode, unlike Thermostat. */
  private mapToActive(status: DeviceStatus): number {
    const C = this.platform.Characteristic;
    return status.power === 1 && status.operationMode !== 'off' ? C.Active.ACTIVE : C.Active.INACTIVE;
  }

  /**
   * What the unit is doing right now.
   *
   * HeaterCooler has a real IDLE state, which Thermostat lacked — so `vent`
   * (fan running, no heating or cooling) and a compressor in standby can both be
   * reported honestly instead of being dressed up as COOL. That removes the whole
   * dry/vent -> COOL workaround upstream needed in 1.7.1: that hack existed only
   * because Thermostat's OFF was both "not running" and "powered down", so an
   * off-scene write got suppressed as redundant. Here on/off is `Active`, a
   * separate characteristic, so a scene turning the unit off always registers.
   */
  private mapToCurrentHeaterCoolerState(status: DeviceStatus): number {
    const C = this.platform.Characteristic.CurrentHeaterCoolerState;

    if (status.power === 0 || status.operationMode === 'off') {
      return C.INACTIVE;
    }
    // Compressor idle but the unit is on and holding its setpoint.
    if (status.standby === true) {
      return C.IDLE;
    }

    switch (status.operationMode) {
      case 'heat':
      case 'autoHeat':
        return C.HEATING;
      case 'cool':
      case 'autoCool':
        return C.COOLING;
      case 'dry':
        // Dehumidify runs the compressor and the coil cold; COOLING is accurate.
        return C.COOLING;
      case 'vent':
        // Fan only: on, moving air, neither heating nor cooling.
        return C.IDLE;
      case 'auto': {
        // Plain 'auto' without the unit telling us which way it went. Infer from
        // the band: above the cool edge -> cooling, below the heat edge ->
        // heating, in between -> genuinely idle.
        const heat = this.getThresholdTemperature('spHeat', 20);
        const cool = this.getThresholdTemperature('spCool', 24);
        if (status.roomTemp > cool) {
          return C.COOLING;
        }
        if (status.roomTemp < heat) {
          return C.HEATING;
        }
        return C.IDLE;
      }
      default:
        return C.INACTIVE;
    }
  }

  /**
   * The requested mode. HeaterCooler's target has only AUTO/HEAT/COOL — no OFF
   * (that is `Active`) and nothing for dry or fan-only. Dry and vent report COOL
   * so the tile stays coherent while their dedicated switches drive them; dry
   * genuinely belongs there, since its setpoint lives in spCool.
   */
  private mapToTargetHeaterCoolerState(status: DeviceStatus): number {
    const C = this.platform.Characteristic.TargetHeaterCoolerState;
    // While the unit is off, the mode a bare ON will turn it on in — not a default.
    // See lastActiveMode.
    const mode = this.toActiveMode(status.operationMode) && status.power === 1
      ? status.operationMode
      : this.lastActiveMode();

    if (this.isAutoMode(mode)) {
      return C.AUTO;
    }
    if (mode === 'heat') {
      return C.HEAT;
    }
    // cool, dry, vent, and anything unrecognised.
    return C.COOL;
  }

  private isAutoMode(operationMode: string): boolean {
    return operationMode.startsWith('auto');
  }

  /**
   * Whether dry mode exposes a settable temperature target on this unit.
   *
   * On the Kumo v3 cloud the dry setpoint lives in `spCool` (there is no spDry
   * field), and the device profile reports `usesSetPointInDryMode`. We treat dry
   * as having a setpoint unless the profile is loaded and explicitly says it
   * doesn't — so the common case still works during the brief window before the
   * async profile_update arrives. Verified live: writing `spCool` while in dry is
   * adopted and the unit stays in dry.
   */
  private dryUsesSetpoint(): boolean {
    return this.deviceProfile === null || this.deviceProfile.usesSetPointInDryMode;
  }

  /**
   * Record HomeKit's mode intent so a concurrent scene setpoint can't revive a
   * unit that's being turned off. Called synchronously (before the command's
   * await) from every mode-changing setter: open the suppression window on
   * `off`, clear it on any active mode.
   */
  private noteModeIntent(operationMode: string): void {
    this.offRequestedAt = operationMode === 'off' ? Date.now() : 0;
  }

  /**
   * Hold a setpoint write for SETPOINT_HOLD_MS before sending it, so a
   * concurrent "AC off" can cancel it whichever order HomeKit dispatched them in.
   *
   *  - 'send'       — go ahead
   *  - 'superseded' — a newer write to the same setpoint arrived; drop this one
   *                   silently (don't cache a stale value over the newer one)
   *  - 'suppressed' — the unit is off / turning off; cache + echo, don't send
   */
  private async holdSetpointWrite(key: string): Promise<'send' | 'superseded' | 'suppressed'> {
    const gen = (this.setpointWriteGen.get(key) || 0) + 1;
    this.setpointWriteGen.set(key, gen);
    await new Promise(resolve => setTimeout(resolve, this.SETPOINT_HOLD_MS));
    if (this.setpointWriteGen.get(key) !== gen) {
      return 'superseded';
    }
    // A turn-on in the same burst may still be held or on the wire. Its outcome
    // is what decides whether the unit is on, so wait for it — see powerOnsInFlight.
    // A failed turn-on leaves the cache at power 0 and the setpoint is suppressed,
    // exactly as before.
    if (this.powerOnsInFlight.size > 0) {
      await Promise.all([...this.powerOnsInFlight]);
      if (this.setpointWriteGen.get(key) !== gen) {
        return 'superseded';
      }
    }
    return this.shouldSuppressSetpoint() ? 'suppressed' : 'send';
  }

  /**
   * Mark a turn-on as in flight until the returned function is called, which the
   * caller does in a `finally` once the write has landed, failed or been dropped.
   */
  private trackPowerOn(): () => void {
    let settle!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.powerOnsInFlight.add(inFlight);
    return () => {
      this.powerOnsInFlight.delete(inFlight);
      settle();
    };
  }

  /**
   * True only while a HomeKit "off" is in flight — the concurrent scene burst.
   *
   * Distinct from shouldSuppressSetpoint(), which is ALSO true for a unit that
   * has simply been off for a while. That distinction matters for fan speed and
   * vane: both are stored preferences it is perfectly reasonable to set on an
   * idle unit ("set every fan to quiet"), and neither revives it — verified live
   * 2026-07-27 by writing all six speeds and all seven vane positions to the
   * powered-off Garage, which reported mode=off throughout. What must still be
   * blocked is a command trailing an off inside the same scene burst.
   */
  private offInFlight(): boolean {
    return Date.now() - this.offRequestedAt < this.OFF_SUPPRESS_WINDOW_MS;
  }

  /**
   * Whether a setpoint write should be suppressed (cached + echoed, not sent).
   * True when the unit is already off, or when a HomeKit off was requested within
   * OFF_SUPPRESS_WINDOW_MS — the window covers the concurrent "AC off" scene
   * burst, where the off command's optimistic state update hasn't landed yet.
   *
   * The off window is tested FIRST, before the cached status, and it has to stay
   * that way. A missing cache means we don't know whether the unit is idle; it is
   * never a reason to let a bare setpoint out behind an off HomeKit dispatched in
   * the same burst — on the LAN path that setpoint carries no mode, so it revives
   * the unit (the 1.7.2 failure). Consulting the cache first short-circuited the
   * whole window whenever it was empty: the first seconds of every startup, and
   * permanently on a unit whose reads answer without a roomTemp (getStatus returns
   * null for those) while its writes still land. `offInFlight()` is the same
   * null-safe primitive the fan-speed and vane writers already guard on.
   */
  private shouldSuppressSetpoint(): boolean {
    if (this.offInFlight()) {
      return true;
    }
    if (!this.currentStatus) {
      return false;
    }
    return this.currentStatus.power === 0 || this.currentStatus.operationMode === 'off';
  }

  /**
   * Tell HomeKit a failed write really failed, when there is nothing to revert to.
   *
   * Every failure path below answers a rejected command by pushing the unit's real
   * state back onto the characteristic — that revert IS the feedback, and it is why
   * the setter can then resolve normally. With no cached status there is no real
   * state to push, so resolving quietly left the Home app displaying whatever the
   * user just set on a unit that never received it. Indefinitely, in local-only
   * mode: a unit that never answers (wrong cryptoSerial, moved DHCP lease) never
   * fills the cache either, so rejecting the setter is the only signal the Home app
   * gets for THAT write. The read path has its own signal since 2.3.4
   * (failIfUnreachable), but it is on a ~45s fuse and a write that just failed
   * should not have to wait it out.
   */
  private failIfNothingToRevert(action: string): void {
    if (this.currentStatus) {
      return;
    }
    this.throwCommunicationFailure(
      `${this.accessory.displayName}: ${action} failed and the unit's state is unknown`,
    );
  }

  /**
   * Refuse every read while the unit is known to be out of contact.
   *
   * A getter answering from `currentStatus` cannot distinguish "this is the unit's
   * state" from "this is the last thing the unit said, hours ago", and it presents
   * both identically. On 2026-09-10 the adapter stopped answering at 14:02:40; the
   * log said so within forty-five seconds, and the tile went on displaying that
   * afternoon's temperature for the rest of the day without a hint that it had
   * stopped being true. A frozen number is worse than no number: nobody checks a
   * reading that looks fine.
   *
   * This weighs more here than upstream. Under `cloudRegion: "ca"` the LAN is the
   * only transport, so no second source ever arrives to correct the tile — which is
   * why the platform arms this in `v3Unavailable` modes only
   * (`platform.ts:noteLocalPollFailure`). Where the cloud still feeds updates a LAN
   * stutter is not an outage, and flapping No Response over a current tile would be
   * its own lie.
   *
   * Every `get*` handler calls this first, display units included: HomeKit marks the
   * whole accessory Not Responding on any failed read, so exempting the one getter
   * that reads config instead of device state would buy nothing and leave a hole for
   * the next getter to fall into. `test/unreachable.test.ts` enumerates the handlers
   * off the prototype and pins that none is missed.
   */
  private failIfUnreachable(): void {
    if (!this.unreachableReason) {
      return;
    }
    this.throwCommunicationFailure(
      `${this.accessory.displayName} is not responding: ${this.unreachableReason}`,
    );
  }

  /**
   * Mark the unit out of contact. Called by the platform, not from here: the
   * accessory sees single reads, and one failed read is routine (the adapter takes
   * about one connection at a time). Only the poller's consecutive-failure streak
   * can tell a stutter from an outage.
   */
  public setUnreachable(reason: string): void {
    this.unreachableReason = reason;
  }

  /** Evidence of contact, from any transport. Idempotent. */
  public clearUnreachable(): void {
    this.unreachableReason = null;
  }

  /**
   * The controls the unit currently reports as locked. Called by the platform, which
   * owns the reading and its schedule; this side only uses it to qualify the log.
   */
  public setLockedControls(locks: ReadonlySet<LockedControl>): void {
    this.lockedControls = locks;
  }

  /**
   * After a command the adapter acknowledged, say so if it touched a locked control.
   *
   * The adapter does not reject a write it ignores, so while a lock is on "sent" is
   * not "applied", and the line a reader finds next to "Command accepted by API" is
   * where that has to be said. Logging only: the command already went out, and will
   * keep going out — refusing it on an unmeasured assumption about how the firmware
   * treats a locked write could leave a heat pump running that someone turned off.
   */
  private noteLockedCommand(commands: Commands): void {
    if (this.lockedControls.size === 0) {
      return;
    }
    const unitIsOn = this.currentStatus
      ? this.currentStatus.power === 1 && this.currentStatus.operationMode !== 'off'
      : null;
    const hit = controlsTouchedBy(commands, unitIsOn).filter((c) => this.lockedControls.has(c));
    if (hit.length === 0) {
      return;
    }
    const now = Date.now();
    if (now - this.lockNoteAt < 60_000) {
      return;
    }
    this.lockNoteAt = now;
    this.platform.log.warn(
      `[LOCAL] ${this.accessory.displayName}: sent, but the unit reports ${describeLocks(new Set(hit))} `
      + "changes as locked — a lock Mitsubishi documents for the kumo app's user and the local remote; "
      + 'whether it reaches this adapter is not known. If this one does not take, that is the likely '
      + 'reason; the adapter would acknowledge it either way.',
    );
  }

  /** See `no-response.ts` — the platform silences handler-less accessories the same way. */
  private throwCommunicationFailure(message: string): never {
    throwCommunicationFailure(this.platform.api, message);
  }

  // ---- HeaterCooler: Active (on/off) --------------------------------------

  async getActive(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    if (!this.currentStatus) {
      return this.platform.Characteristic.Active.INACTIVE;
    }
    return this.mapToActive(this.currentStatus);
  }

  /**
   * Turn the unit on or off, independently of its mode.
   *
   * HomeKit sends Active=1 with no mode of its own, so one has to be chosen.
   *
   * On a unit that is already ON there is nothing to send (see the first check
   * below). On a unit that is OFF it restores the heat, cool or auto the unit was
   * last on in, which this accessory remembers itself — the cached `operationMode`
   * reads 'off' and the LAN status carries no previous mode. See lastActiveMode.
   * Until 2.3.14 it did not: defaultOnMode() decided, and every bare ON came up in
   * AUTO. That ON is held through the scene burst first, and dropped if the burst
   * carries a mode write — see modeWriteAt.
   */
  async setActive(value: CharacteristicValue): Promise<void> {
    const on = value === this.platform.Characteristic.Active.ACTIVE;

    // ON for a unit that is already running changes nothing, so nothing is sent.
    // A scene that switches mode pushes Active=ON alongside TargetHeaterCoolerState,
    // concurrently and in either order. Re-sending the remembered mode raced the
    // scene's own mode write, and whichever landed last won: upstream saw a morning
    // HEAT scene leave units in the COOL an evening scene had set (2026-10-09).
    // The narrower skip this replaces compared mode strings and missed a cached
    // 'autoHeat' / 'autoCool', which normalise to a different 'auto'. An off IN
    // FLIGHT still lets the ON through: the cache has not caught up with the off,
    // and swallowing the ON would leave the unit off. Ported from upstream ecb59a1.
    if (on && !this.offInFlight() &&
        this.currentStatus?.power === 1 && this.currentStatus.operationMode !== 'off') {
      this.platform.log.debug(
        `[ACTIVE] ${this.accessory.displayName}: HomeKit sent ON, already on — nothing to send`,
      );
      this.service.updateCharacteristic(
        this.platform.Characteristic.Active,
        this.platform.Characteristic.Active.ACTIVE,
      );
      return;
    }

    const gen = ++this.activeWriteGen;

    let operationMode: 'off' | 'heat' | 'cool' | 'auto' | 'dry' | 'vent';
    if (!on) {
      operationMode = 'off';
    } else {
      // The cached mode is only usable while the cache still shows the unit on
      // (an off in flight). Once it is off the cache says 'off', which is where
      // the remembered mode comes in.
      operationMode = this.toActiveMode(this.currentStatus?.operationMode) ?? this.lastActiveMode();
    }

    this.platform.log.info(
      `[ACTIVE] ${this.accessory.displayName}: HomeKit sent ${on ? 'ON' : 'OFF'} -> mode ${operationMode}`,
    );

    // Synchronously (before the await) note the off/active intent so a setpoint
    // write dispatched later in the same scene burst is suppressed rather than
    // reviving the unit. See offRequestedAt.
    this.noteModeIntent(operationMode);

    // An ON stays in flight from here until it lands, fails or is dropped, so a
    // setpoint in the same burst waits for its outcome. See powerOnsInFlight.
    const settle = on ? this.trackPowerOn() : () => {};
    try {
      // An ON for an off unit waits out the scene burst. See modeWriteAt.
      if (on) {
        const heldAt = Date.now();
        if (heldAt - this.modeWriteAt >= this.ACTIVE_ON_HOLD_MS) {
          await new Promise(resolve => setTimeout(resolve, this.ACTIVE_ON_HOLD_MS));
        }
        if (this.modeWriteAt > heldAt - this.ACTIVE_ON_HOLD_MS) {
          this.platform.log.info(
            `[ACTIVE] ${this.accessory.displayName}: a mode write in the same burst turns it on — nothing to send`,
          );
          return;
        }
        if (this.activeWriteGen !== gen) {
          this.platform.log.debug(
            `[ACTIVE] ${this.accessory.displayName}: a newer on/off write replaced this ON — not sending`,
          );
          return;
        }
      }

      // The unit may have come on in this mode while the ON was held — a poll
      // showing the wall remote's work, say. Skip only when nothing would change,
      // and NEVER skip an off: an off command must always reach the unit.
      if (on && this.currentStatus?.operationMode === operationMode) {
        this.platform.log.debug(
          `[ACTIVE] ${this.accessory.displayName}: already ${operationMode} — not sending`,
        );
        this.service.updateCharacteristic(
          this.platform.Characteristic.Active,
          this.platform.Characteristic.Active.ACTIVE,
        );
        return;
      }

      const success = await this.sendDeviceCommand({ operationMode });

      if (!success) {
        this.platform.log.error(`[ACTIVE] ${this.accessory.displayName}: failed to turn ${on ? 'ON' : 'OFF'}`);
        setTimeout(() => {
          if (this.currentStatus) {
            this.service.updateCharacteristic(
              this.platform.Characteristic.Active,
              this.mapToActive(this.currentStatus),
            );
          }
        }, 100);
        this.failIfNothingToRevert(`turning the unit ${on ? 'ON' : 'OFF'}`);
        return;
      }

      if (this.currentStatus) {
        this.currentStatus.operationMode = operationMode;
        this.currentStatus.power = on ? 1 : 0;
        this.refreshClimateCharacteristics();
      }
      if (!on) {
        this.fanOnlyService?.updateCharacteristic(this.platform.Characteristic.On, false);
        this.dryService?.updateCharacteristic(this.platform.Characteristic.On, false);
      }
      this.notifyStatusListeners();
    } finally {
      settle();
    }
  }

  /** `mode` as a mode the unit can be on in, or null for 'off', missing or unknown. */
  private toActiveMode(mode: string | null | undefined): ActiveMode | null {
    if (!mode) {
      return null;
    }
    if (this.isAutoMode(mode)) {
      return 'auto';
    }
    return mode === 'heat' || mode === 'cool' || mode === 'dry' || mode === 'vent' ? mode : null;
  }

  /** `mode` as one the climate tile's picker can show, or null. */
  private toPowerOnMode(mode: string | null | undefined): PowerOnMode | null {
    const active = this.toActiveMode(mode);
    return active === 'heat' || active === 'cool' || active === 'auto' ? active : null;
  }

  /** Whether this unit can be turned on in `mode`, as far as its profile says. */
  private canPowerOnIn(mode: PowerOnMode): boolean {
    const profile = this.deviceProfile;
    if (!profile || mode === 'cool') {
      return true;
    }
    // The same two rules that build the picker's validValues: no HEAT or AUTO on a
    // unit that cannot heat, and no AUTO where the adapter's autoModePrevention
    // hides it (DeviceProfile.hasModeAuto).
    return profile.hasModeHeat && (mode === 'heat' || profile.hasModeAuto !== false);
  }

  /**
   * The mode a plain "on" turns the unit on in: the heat, cool or auto it was
   * last on in.
   *
   * An off unit reports `mode: 'off'`, so the cached status cannot say what to
   * come back as, and until this existed every "turn on" to Siri, every scene or
   * automation that only powers the unit on, and the fan tile's ON brought an off
   * unit up in AUTO, whatever it had been doing. Measured on a GX15 on 2026-11-29:
   * a unit in Cool, turned off and on again by Siri, came back in Auto — and with
   * both setpoints at 22 °C its heating setpoint came back at 20.5, lowered on
   * the unit's side to keep the 1.5 °C band AUTO requires (docs/protocol.md).
   * Back in Heat it then heated to 20.5, with nothing to say so.
   *
   * mapToTargetHeaterCoolerState shows this same mode while the unit is off, so
   * what the picker would display is what a bare ON delivers. Upstream found that
   * Home can send Active=1 alone when the user picks the mode the tile already
   * shows; on that GX15 the Home app sent the mode as well, but the rule costs
   * nothing and holds either way.
   *
   * That rule is why Dry and Fan-only are NOT remembered here. The picker cannot
   * show them (both read as COOL while they run), so a unit last on in Dry would
   * show Cool and come back dehumidifying. They are excursions made with their
   * own switches; the tile returns to the heat, cool or auto from before them.
   *
   * The profile is applied when the value is READ, not only when it is stored: a
   * unit that cannot heat never comes back in heat or auto, and one whose adapter
   * prevents AUTO never comes back in auto, whatever a mirror push, the unit's own
   * memory, or a value cached before the profile arrived put here. The adapter
   * answers HTTP 200 to a mode it cannot do and ignores it, so that unit could
   * otherwise no longer be turned on with a bare ON at all.
   *
   * Kept in accessory.context, and the accessory cache is asked to save it when
   * it changes: Homebridge otherwise writes that cache only at a clean shutdown,
   * so a crash would bring back the mode from before. When nothing is remembered
   * yet it is seeded from `previousOperationMode`, the unit's own memory of its
   * last mode — which only the v3 stream carries. Under `cloudRegion: "ca"` there
   * is no such seed: the memory starts the first time the unit is seen running,
   * and a bare ON before that still falls back to the default.
   *
   * Ported from upstream ukaratay/homebridge-mitsubishi-heatpump 7c7e752, which
   * found it by reading homebridge-mitsubishi-comfort 36dae3e ("the fork turned
   * every off unit on in AUTO"). The AUTO-prevention rule and the save are ours.
   */
  private lastActiveMode(): PowerOnMode {
    const remembered = this.toPowerOnMode(this.accessory.context.lastActiveMode);
    return remembered && this.canPowerOnIn(remembered) ? remembered : this.defaultOnMode();
  }

  /** Record the mode of a unit that is on. Called wherever the cached status changes. */
  private rememberActiveMode(): void {
    const status = this.currentStatus;
    if (!status || status.power !== 1) {
      return;
    }
    const mode = this.toPowerOnMode(status.operationMode);
    if (mode) {
      this.storeActiveMode(mode);
    }
  }

  /** Take the unit's own remembered mode when we have none of our own. */
  private seedActiveMode(previousOperationMode: string | null | undefined): void {
    if (this.accessory.context.lastActiveMode) {
      return;
    }
    const mode = this.toPowerOnMode(previousOperationMode);
    if (mode) {
      this.storeActiveMode(mode);
    }
  }

  /** Keep `mode` in the accessory's context, and have the cache saved when it changed. */
  private storeActiveMode(mode: PowerOnMode): void {
    if (this.accessory.context.lastActiveMode === mode) {
      return;
    }
    this.accessory.context.lastActiveMode = mode;
    // Called in the middle of applying a status, before anything is pushed to
    // HomeKit. processZoneUpdate catches what escapes, but by abandoning the whole
    // update: the tile would keep the previous state. The save is a convenience —
    // the value is already in the context, and a clean shutdown writes it anyway —
    // so a failure here must cost a log line, never the update it rode in on.
    try {
      this.platform.api.updatePlatformAccessories([this.accessory]);
    } catch (err) {
      this.platform.log.debug(
        `${this.accessory.displayName}: could not save the remembered mode yet `
        + `(${err instanceof Error ? err.message : String(err)}); it is saved at shutdown.`,
      );
    }
  }

  /**
   * Mode to use when HomeKit says "on" and we have nothing remembered: AUTO where
   * the unit offers it, otherwise COOL — the one mode every unit has. COOL used to
   * be reached only for a unit that cannot heat; a unit that heats but whose
   * adapter prevents AUTO got an 'auto' it ignores.
   */
  private defaultOnMode(): PowerOnMode {
    return this.canPowerOnIn('auto') ? 'auto' : 'cool';
  }

  // ---- HeaterCooler: mode --------------------------------------------------

  async getCurrentHeaterCoolerState(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    if (!this.currentStatus) {
      return this.platform.Characteristic.CurrentHeaterCoolerState.INACTIVE;
    }
    return this.mapToCurrentHeaterCoolerState(this.currentStatus);
  }

  async getTargetHeaterCoolerState(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    if (!this.currentStatus) {
      return this.platform.Characteristic.TargetHeaterCoolerState.AUTO;
    }
    return this.mapToTargetHeaterCoolerState(this.currentStatus);
  }

  async setTargetHeaterCoolerState(value: CharacteristicValue): Promise<void> {
    const C = this.platform.Characteristic.TargetHeaterCoolerState;

    let operationMode: 'heat' | 'cool' | 'auto';
    switch (value) {
      case C.HEAT: operationMode = 'heat'; break;
      case C.COOL: operationMode = 'cool'; break;
      case C.AUTO: operationMode = 'auto'; break;
      default:
        this.platform.log.error('Unknown target heater-cooler state:', value);
        return;
    }

    this.platform.log.info(`[MODE CHANGE] ${this.accessory.displayName}: HomeKit sent ${operationMode.toUpperCase()}`);

    // Guarded on offInFlight(), NOT shouldSuppressSetpoint(): picking a mode on a
    // unit that is merely off is how a user turns it back on, and that must keep
    // working. What must not go through is a mode trailing an off inside the same
    // scene burst — every mode here is an active one, so it revives the unit the
    // way a trailing setpoint does, and it does worse than the other writers: the
    // noteModeIntent below would clear the window for everything dispatched behind
    // it. Checked BEFORE that call for exactly that reason. Turning the unit on
    // clears the window through setActive, so an on+mode pair is unaffected.
    if (this.offInFlight()) {
      this.platform.log.debug(
        `[MODE CHANGE] ${this.accessory.displayName}: an off is in flight — not sending ${operationMode}`,
      );
      setTimeout(() => {
        if (this.currentStatus) {
          this.service.updateCharacteristic(
            this.platform.Characteristic.TargetHeaterCoolerState,
            this.mapToTargetHeaterCoolerState(this.currentStatus),
          );
        }
      }, 100);
      return;
    }

    // A mode is always an active mode here — HeaterCooler expresses off through
    // Active — so this clears any pending off-suppression window.
    this.noteModeIntent(operationMode);
    // ...and it powers the unit on by itself, so an ON held in the same burst is
    // dropped rather than sent beside it. See modeWriteAt.
    this.modeWriteAt = Date.now();

    const settle = this.trackPowerOn();
    try {
      const success = await this.sendDeviceCommand({ operationMode });

      if (success) {
        this.platform.log.info(`[MODE CHANGE] ${this.accessory.displayName}: Command accepted by API`);
        if (this.currentStatus) {
          this.currentStatus.operationMode = operationMode;
          this.currentStatus.power = 1;
          this.refreshClimateCharacteristics();
        }
        // Picking a heat/cool/auto mode leaves fan-only and dry inactive.
        this.fanOnlyService?.updateCharacteristic(this.platform.Characteristic.On, false);
        this.dryService?.updateCharacteristic(this.platform.Characteristic.On, false);
        this.notifyStatusListeners();
      } else {
        this.platform.log.error(`[MODE CHANGE] ${this.accessory.displayName}: Failed to set mode to ${operationMode}`);
        this.failIfNothingToRevert(`setting mode ${operationMode}`);
      }
    } finally {
      settle();
    }
  }

  /** Push Active + both state characteristics from the current cached status. */
  private refreshClimateCharacteristics(): void {
    // Every power or mode change we make ourselves ends here, so this is where a
    // command's mode is remembered; updates from the unit go through
    // processZoneUpdate. See lastActiveMode.
    this.rememberActiveMode();
    if (!this.currentStatus) {
      return;
    }
    this.service.updateCharacteristic(
      this.platform.Characteristic.Active, this.mapToActive(this.currentStatus));
    this.service.updateCharacteristic(
      this.platform.Characteristic.CurrentHeaterCoolerState,
      this.mapToCurrentHeaterCoolerState(this.currentStatus));
    this.service.updateCharacteristic(
      this.platform.Characteristic.TargetHeaterCoolerState,
      this.mapToTargetHeaterCoolerState(this.currentStatus));
  }

  // ---- Fanv2: speed, auto/manual, swing -----------------------------------

  /**
   * The Fanv2 service: everything about air movement in one place.
   *
   * HeaterCooler cannot express "fan auto" — TargetFanState is a Fanv2
   * characteristic — which is the whole reason this service exists. Speed lives
   * on RotationSpeed (five real detents, no zero), auto/manual on TargetFanState,
   * and swing on SwingMode once the profile confirms the unit has one.
   */
  private setupFanService(): void {
    if (this.fanService) {
      return;
    }
    const C = this.platform.Characteristic;
    const name = `${this.accessory.context.device.displayName} Fan`;
    const existing = this.accessory.getServiceById(this.platform.Service.Fanv2, 'airflow');

    this.fanService = existing ||
      this.accessory.addService(this.platform.Service.Fanv2, name, 'airflow');
    // Name only. ConfiguredName is NOT in Fanv2's required or optional set, and
    // adding it makes Homebridge log a characteristic warning on every start
    // ("Adding anyway"). The same is true of Switch, so the Dry/Fan-only switches
    // inherited from upstream will warn too if they are enabled.
    this.fanService.setCharacteristic(C.Name, name);
    // Simply not setting it does not remove one a previous version already
    // persisted into the accessory cache, so strip it explicitly.
    this.removeStaleCharacteristic(this.fanService, C.ConfiguredName);

    this.fanService.getCharacteristic(C.Active)
      .onGet(this.getFanActive.bind(this))
      .onSet(this.setFanActive.bind(this));

    this.fanService.getCharacteristic(C.CurrentFanState)
      .onGet(this.getCurrentFanState.bind(this));

    // TargetFanState is registered from applyDeviceProfile, gated on the unit
    // actually having an auto fan mode — offering an Auto segment on a unit that
    // cannot do it would just produce a command it ignores.

    this.fanService.getCharacteristic(C.RotationSpeed)
      // Five evenly spaced positions across the full range: 0/25/50/75/100, one
      // per real speed, no duplicates and nothing dead. minValue must stay 0
      // regardless — hap-nodejs REJECTS a client write below minValue with -70410
      // rather than clamping it, and the Home app sends 0 when a fan slider is
      // dragged to the bottom.
      .setProps({ minValue: 0, maxValue: 100, minStep: FAN_PCT_STEP })
      .onGet(this.getRotationSpeed.bind(this))
      .onSet(this.setRotationSpeed.bind(this));

    this.linkSecondaryService(this.fanService);

    // Deliberately NO publishStructureChange() here. This runs from the
    // constructor, where the HeaterCooler itself is also added without one:
    // Homebridge's own registration (and its cache save) picks up everything the
    // constructor builds. Publishing here would fire before the accessory is
    // registered on a fresh install, and it would break the invariant that
    // nothing is published until a device profile actually changes something.
    // The lazy services (Slats, HumiditySensor, the switches) DO publish, because
    // they are created later from async profile/status events.
  }

  /**
   * Declare the HeaterCooler as this accessory's primary service and hang the
   * secondary ones off it.
   *
   * `primary` and `linked` are both part of a service's HAP representation, so
   * controllers are told which tile is the accessory and which services belong
   * *to* it rather than standing alone. This is the documented way to say "the
   * fan is part of this heat pump", as opposed to being an independent fan that
   * a room-level or category-wide command should sweep up.
   *
   * Guarded because a bare Service stub has neither method, and this runs from
   * the constructor where a throw would take out the whole accessory.
   */
  private linkSecondaryService(secondary: Service | null): void {
    if (!secondary) {
      return;
    }
    const primary = this.service as unknown as {
      setPrimaryService?: (v?: boolean) => void;
      addLinkedService?: (s: Service) => void;
    };
    if (typeof primary.setPrimaryService === 'function') {
      primary.setPrimaryService(true);
    }
    if (typeof primary.addLinkedService === 'function') {
      primary.addLinkedService(secondary);
    }
  }

  /**
   * Remove a characteristic an earlier version of this plugin left on a service.
   *
   * Guarded on the methods existing: hap-nodejs Services have testCharacteristic
   * and removeCharacteristic, but a stub may not, and this runs during
   * construction where a throw would take out the whole accessory.
   */
  private removeStaleCharacteristic(service: Service, char: unknown): void {
    const svc = service as unknown as {
      testCharacteristic?: (c: unknown) => boolean;
      getCharacteristic?: (c: unknown) => unknown;
      removeCharacteristic?: (c: unknown) => void;
    };
    if (typeof svc.testCharacteristic !== 'function' ||
        typeof svc.removeCharacteristic !== 'function' ||
        typeof svc.getCharacteristic !== 'function') {
      return;
    }
    if (svc.testCharacteristic(char)) {
      svc.removeCharacteristic(svc.getCharacteristic(char));
      this.platform.log.debug(
        `${this.accessory.displayName}: removed a stale characteristic left by an earlier version`,
      );
    }
  }

  /** Fan speed -> RotationSpeed percent. `auto` has no slider position. */
  private fanSpeedToRotation(speed: string): number {
    // Case-insensitive: pykumo reports `Low` (capitalised) on 4-speed units, and
    // an exact match would score that -1 and render it as the slowest speed.
    const known = normalizeFanSpeed(speed);
    if (!known) {
      this.platform.log.debug(
        `${this.accessory.displayName}: unrecognised fan speed "${speed}" from the unit`,
      );
      return (FAN_SPEEDS.indexOf(this.lastManualFan) - 1) * FAN_PCT_STEP;
    }
    if (known === 'auto') {
      // In auto the slider shows the last real speed observed. TargetFanState is
      // what actually tells the user the unit is choosing for itself.
      return (FAN_SPEEDS.indexOf(this.lastManualFan) - 1) * FAN_PCT_STEP;
    }
    return (FAN_SPEEDS.indexOf(known) - 1) * FAN_PCT_STEP;
  }

  /** RotationSpeed percent -> a real fan speed. Never returns 'auto'. */
  private rotationToFanSpeed(pct: number): FanSpeed {
    // 0/25/50/75/100 -> FAN_SPEEDS[1..5]; index 0 is the auto sentinel and is not
    // reachable from this slider.
    const i = Math.round(pct / FAN_PCT_STEP) + 1;
    return FAN_SPEEDS[Math.min(Math.max(i, 1), FAN_SPEEDS.length - 1)];
  }

  async getFanActive(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    if (!this.currentStatus) {
      return this.platform.Characteristic.Active.INACTIVE;
    }
    return this.mapToActive(this.currentStatus);
  }

  /**
   * Turning the fan tile OFF is refused; turning it ON turns the unit on.
   *
   * Apple documents room-scoped Siri fan commands ("Turn off the fan.", "Turn on
   * the fan in the office."), and a HomePod answers a bare "turn off the fan" for
   * its own room. If this delegated an INACTIVE write through to the unit's
   * power, any of those would shut down the heat pump — the same shape as the
   * Slats service being swept up by a blinds command.
   *
   * So an off is bounced: the characteristic is put back a moment later, which is
   * what Home Assistant's HomeKit bridge does for exactly this case
   * (climate_base.py `_set_fan_active` -> `_reject_char_write`). Off belongs on
   * the climate tile, where the user is unambiguously talking about the unit.
   */
  async setFanActive(value: CharacteristicValue): Promise<void> {
    const C = this.platform.Characteristic.Active;
    if (value === C.INACTIVE) {
      this.platform.log.info(
        `[FAN] ${this.accessory.displayName}: ignoring a fan-tile OFF — a mini-split's ` +
        'fan cannot run independently, and honouring this would let a room-wide ' +
        '"turn off the fan" shut down the heat pump. Use the climate tile to turn it off.',
      );
      setTimeout(() => {
        if (this.currentStatus) {
          this.fanService?.updateCharacteristic(
            this.platform.Characteristic.Active, this.mapToActive(this.currentStatus));
        }
      }, 100);
      return;
    }

    // An ON trailing an off inside the same scene burst must NOT go through, for
    // the same reason the mode writer refuses one — and it was the last door left
    // open. An "AC off" scene captures the accessory's whole state, and this
    // accessory publishes a Fanv2 tile alongside the climate tile: a scene
    // recorded while the unit was running stores that tile as ACTIVE and re-pushes
    // it on every trigger. Delegating it revived the unit, and worse, setActive's
    // noteModeIntent then CLEARED the suppression window, so the setpoints
    // dispatched behind it were sent too instead of being cached.
    //
    // Observed live 2026-08-20: a scene whose only purpose was to stop the heat
    // pump left it running in auto, with both AUTO setpoints accepted 1s later.
    //
    // Only an off IN FLIGHT blocks. "Turn on the fan" on an idle unit still turns
    // it on, which is the whole point of delegating an ON here.
    if (this.offInFlight()) {
      this.platform.log.debug(
        `[FAN] ${this.accessory.displayName}: an off is in flight — not turning the unit on`,
      );
      setTimeout(() => {
        if (this.currentStatus) {
          this.fanService?.updateCharacteristic(
            this.platform.Characteristic.Active, this.mapToActive(this.currentStatus));
        }
      }, 100);
      return;
    }

    await this.setActive(value);
  }

  async getCurrentFanState(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    const C = this.platform.Characteristic.CurrentFanState;
    if (!this.currentStatus ||
        this.mapToActive(this.currentStatus) === this.platform.Characteristic.Active.INACTIVE) {
      return C.INACTIVE;
    }
    // Standby means the compressor is idle: the unit is on but not working.
    return this.currentStatus.standby === true ? C.IDLE : C.BLOWING_AIR;
  }

  async getTargetFanState(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    const C = this.platform.Characteristic.TargetFanState;
    // normalizeFanSpeed, as the push path does: some units report the capitalised
    // `Auto`, and an exact match would read it back as MANUAL. Ported from upstream a3fd80e.
    return normalizeFanSpeed(this.currentStatus?.fanSpeed ?? '') === 'auto' ? C.AUTO : C.MANUAL;
  }

  async setTargetFanState(value: CharacteristicValue): Promise<void> {
    const C = this.platform.Characteristic.TargetFanState;
    this.platform.log.info(
      `[FAN] ${this.accessory.displayName}: HomeKit sent ` +
      `${value === C.AUTO ? 'AUTO' : 'MANUAL'}`,
    );
    this.queueFanIntent({ auto: value === C.AUTO });
  }

  /**
   * Collect the fan writes of a single HAP request before sending anything.
   *
   * HomeKit sends a scene as ONE write request carrying several characteristics,
   * and hap-nodejs dispatches every handler in that request concurrently without
   * awaiting (Accessory.js runs `handleCharacteristicWrite(...).then(...)` in a
   * plain loop). A scene that sets "fan auto" also re-sends the captured
   * RotationSpeed, so whichever handler ran last used to win: setting auto landed
   * in manual roughly at random. Buffering to the next tick makes the pair one
   * intent, and an explicit AUTO beats the mode merely implied by a slider value.
   */
  private queueFanIntent(patch: { auto?: boolean; speed?: FanSpeed }): void {
    this.pendingFan = { ...(this.pendingFan ?? {}), ...patch };
    if (this.fanFlushTimer) {
      return;
    }
    this.fanFlushTimer = setTimeout(() => {
      this.fanFlushTimer = null;
      const intent = this.pendingFan;
      this.pendingFan = null;
      if (!intent) {
        return;
      }
      // Explicit AUTO wins over any speed in the same burst; otherwise the speed
      // (or, for a bare MANUAL, the last real speed the unit was seen at).
      const speed: FanSpeed = intent.auto === true
        ? 'auto'
        : (intent.speed ?? this.lastManualFan);
      this.writeFanSpeed(speed).catch((err) => this.queuedFanWriteFailed(err));
    }, 0);
  }

  /**
   * A queued fan write runs from a bare setTimeout, where nothing above it catches:
   * a rejection there would be an unhandled one, and take the whole Homebridge
   * process down with every other plugin in it. Both transports report failure by
   * returning false, so this is a backstop, not a code path. Ported from upstream
   * f81895c.
   */
  private queuedFanWriteFailed(err: unknown): void {
    this.platform.log.error(
      `[FAN SPEED] ${this.accessory.displayName}: write failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    // Deferred, as every revert here is: HAP stores the written value after the
    // handler returns.
    setTimeout(() => this.syncFanCharacteristics(this.currentStatus?.fanSpeed ?? 'auto'), 100);
  }

  async getRotationSpeed(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    return this.fanSpeedToRotation(this.currentStatus?.fanSpeed ?? 'auto');
  }

  async setRotationSpeed(value: CharacteristicValue): Promise<void> {
    const pct = value as number;
    // 0 is the quietest speed, not "off" — see the note on FAN_PCT_STEP. Off
    // stays on the climate tile so a command aimed at "the fan" cannot stop the
    // heat pump (see setFanActive).
    const fanSpeed = this.rotationToFanSpeed(pct);
    this.platform.log.info(
      `[FAN SPEED] ${this.accessory.displayName}: HomeKit sent ${pct} -> "${fanSpeed}"`,
    );
    // Deliberately NOT force-pushing MANUAL here: that is what let a scene's
    // trailing speed override an explicit AUTO in the same burst. queueFanIntent
    // resolves the two together.
    this.queueFanIntent({ speed: fanSpeed });
  }

  /** Send a fan speed and reconcile the fan characteristics. */
  private async writeFanSpeed(fanSpeed: FanSpeed): Promise<void> {
    // Guarded on offInFlight(), NOT shouldSuppressSetpoint(): a fan write is fine
    // on a unit that is merely off (it is a stored preference and does not revive
    // it), but must not trail an off inside a scene burst.
    if (this.offInFlight()) {
      this.platform.log.debug(
        `[FAN SPEED] ${this.accessory.displayName}: an off is in flight — not sending`,
      );
      return;
    }

    // A slider drag emits one HAP request per position, each in its own event-loop
    // tick, so queueFanIntent's same-tick coalescing does not merge them — and
    // HomeKit re-sends the same value repeatedly. Observed live 2026-08-19 on a
    // single unit: sixteen writes for three adjustments, including eight identical
    // "quiet" in two seconds. The adapter tolerates about one local connection at a
    // time (hence LocalKumoClient's per-device mutex), so each redundant write is a
    // lock acquisition that changes nothing and risks wedging it. Skip a speed the
    // unit is already known to be at; a genuine change still writes, and the local
    // poll corrects any drift the wall remote introduced.
    if (this.currentStatus?.fanSpeed === fanSpeed) {
      this.platform.log.debug(
        `[FAN SPEED] ${this.accessory.displayName}: already "${fanSpeed}" — not sending`,
      );
      this.syncFanCharacteristics(fanSpeed);
      return;
    }

    const success = await this.sendDeviceCommand({ fanSpeed });

    if (success) {
      if (fanSpeed !== 'auto') {
        this.lastManualFan = fanSpeed;
      }
      if (this.currentStatus) {
        this.currentStatus.fanSpeed = fanSpeed;
      }
      this.syncFanCharacteristics(fanSpeed);
      this.notifyStatusListeners();
    } else {
      this.platform.log.error(
        `[FAN SPEED] ${this.accessory.displayName}: failed to set "${fanSpeed}"`,
      );
      this.syncFanCharacteristics(this.currentStatus?.fanSpeed ?? 'auto');
    }
  }

  /** Push every fan-derived characteristic from one device value. */
  private syncFanCharacteristics(speed: string): void {
    if (!this.fanService) {
      return;
    }
    const C = this.platform.Characteristic;
    const known = normalizeFanSpeed(speed);
    if (known && known !== 'auto') {
      this.lastManualFan = known;
    }
    if (this.targetFanStateRegistered) {
      this.fanService.updateCharacteristic(
        C.TargetFanState,
        known === 'auto' ? C.TargetFanState.AUTO : C.TargetFanState.MANUAL,
      );
    }
    this.fanService.updateCharacteristic(C.RotationSpeed, this.fanSpeedToRotation(speed));
    if (this.currentStatus) {
      this.fanService.updateCharacteristic(C.Active, this.mapToActive(this.currentStatus));
    }
  }


  // ---- Display units -------------------------------------------------------

  async getTemperatureDisplayUnits(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    const C = this.platform.Characteristic.TemperatureDisplayUnits;
    return this.accessory.context.displayUnits === 'C' ? C.CELSIUS : C.FAHRENHEIT;
  }

  async setTemperatureDisplayUnits(value: CharacteristicValue): Promise<void> {
    const C = this.platform.Characteristic.TemperatureDisplayUnits;
    this.accessory.context.displayUnits = value === C.CELSIUS ? 'C' : 'F';
    this.platform.api.updatePlatformAccessories([this.accessory]);
  }

  // ---- Vane (swing + discrete positions) ----------------------------------
  // The device holds ONE vane field, which carries both the fixed blade angles
  // and the two non-angle states ('auto', 'swing'). HomeKit splits that across
  // SwingMode (a toggle) and, optionally, a Slats service with a tilt angle.
  // Both drive the same field, so they are kept in sync from one place.
  //
  // The write path for any of this did not exist upstream: `Commands` had no
  // vane member at all. Every value below is live-verified as accepted by the
  // adapter; note it returns HTTP 200 for garbage and silently ignores it, so
  // isVaneDirection is the only thing standing between a typo and a no-op.

  private vaneToTilt(vane: string): number | null {
    return VANE_TILT.find((v) => v.vane === vane)?.angle ?? null;
  }

  private tiltToVane(angle: number): VaneDirection {
    let best = VANE_TILT[0];
    for (const v of VANE_TILT) {
      if (Math.abs(v.angle - angle) < Math.abs(best.angle - angle)) {
        best = v;
      }
    }
    return best.vane;
  }

  /** Push every vane-derived characteristic from one device value. */
  private syncVaneCharacteristics(vane: string): void {
    const C = this.platform.Characteristic;
    const swinging = vane === 'swing';

    if (!swinging && isVaneDirection(vane) && vane !== 'auto') {
      this.lastFixedVane = vane;
    }

    if (this.swingModeRegistered) {
      this.service.updateCharacteristic(
        C.SwingMode,
        swinging ? C.SwingMode.SWING_ENABLED : C.SwingMode.SWING_DISABLED,
      );
    }

    if (this.slatsService) {
      this.slatsService.updateCharacteristic(
        C.CurrentSlatState,
        swinging ? C.CurrentSlatState.SWINGING : C.CurrentSlatState.FIXED,
      );
      const tilt = this.vaneToTilt(vane);
      if (tilt !== null) {
        this.slatsService.updateCharacteristic(C.CurrentTiltAngle, tilt);
        this.slatsService.updateCharacteristic(C.TargetTiltAngle, tilt);
      }
    }
  }

  /**
   * Put SwingMode and the slats back on the vane the unit is really in.
   *
   * Deferred, never synchronous: hap-nodejs assigns the written value AFTER the
   * onSet handler resolves (`Characteristic.handleSetRequest` awaits the handler,
   * then sets `this.value`), so a revert made inside the handler is overwritten and
   * the tile keeps showing a vane the unit is not in. Ported from upstream b09ebc4.
   */
  private revertVaneSoon(): void {
    setTimeout(() => {
      this.syncVaneCharacteristics(this.currentStatus?.airDirection ?? 'auto');
    }, 100);
  }

  /** Send a vane value, validate it, and reconcile the characteristics. */
  private async writeVane(vane: VaneDirection, label: string): Promise<boolean> {
    if (!isVaneDirection(vane)) {
      this.platform.log.error(`[${label}] ${this.accessory.displayName}: refusing invalid vane "${vane}"`);
      this.revertVaneSoon();
      return false;
    }

    // Same rule as fan speed: allowed on an idle unit, blocked while an off is
    // in flight so it cannot trail an off in a scene burst.
    if (this.offInFlight()) {
      this.platform.log.debug(
        `[${label}] ${this.accessory.displayName}: an off is in flight — not sending vane`,
      );
      this.revertVaneSoon();
      return false;
    }

    const success = await this.sendDeviceCommand({ vaneDir: vane });
    if (success) {
      if (this.currentStatus) {
        this.currentStatus.airDirection = vane;
      }
      this.syncVaneCharacteristics(vane);
      this.notifyStatusListeners();
    } else {
      this.platform.log.error(`[${label}] ${this.accessory.displayName}: failed to set vane "${vane}"`);
      this.revertVaneSoon();
    }
    return success;
  }

  async getSwingMode(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    const C = this.platform.Characteristic.SwingMode;
    return this.currentStatus?.airDirection === 'swing' ? C.SWING_ENABLED : C.SWING_DISABLED;
  }

  async setSwingMode(value: CharacteristicValue): Promise<void> {
    const C = this.platform.Characteristic.SwingMode;
    // Turning swing off restores the last fixed position the unit was actually
    // observed in, falling back to 'auto' — the device has one field, so "not
    // swinging" has to mean some concrete position.
    const vane: VaneDirection = value === C.SWING_ENABLED ? 'swing' : this.lastFixedVane;
    this.platform.log.info(
      `[VANE] ${this.accessory.displayName}: swing ${value === C.SWING_ENABLED ? 'ON' : 'OFF'} -> "${vane}"`,
    );
    await this.writeVane(vane, 'VANE');
  }

  async getCurrentSlatState(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    const C = this.platform.Characteristic.CurrentSlatState;
    return this.currentStatus?.airDirection === 'swing' ? C.SWINGING : C.FIXED;
  }

  async getTargetTiltAngle(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    return this.vaneToTilt(this.currentStatus?.airDirection ?? '') ?? 0;
  }

  async setTargetTiltAngle(value: CharacteristicValue): Promise<void> {
    const vane = this.tiltToVane(value as number);
    this.platform.log.info(
      `[VANE] ${this.accessory.displayName}: tilt ${value}° -> "${vane}"`,
    );
    await this.writeVane(vane, 'VANE');
  }

  private setupSlatsService(): void {
    if (this.slatsService) {
      return;
    }
    const C = this.platform.Characteristic;
    const existing = this.accessory.getService(this.platform.Service.Slats);
    const name = `${this.accessory.context.device.displayName} Vane`;

    this.slatsService = existing || this.accessory.addService(this.platform.Service.Slats, name);
    this.slatsService.setCharacteristic(C.Name, name);
    // These are ceiling cassettes and wall units: the blade that moves is the
    // horizontal one, tilting the airflow up and down.
    this.slatsService.setCharacteristic(C.SlatType, C.SlatType.HORIZONTAL);

    this.slatsService.getCharacteristic(C.CurrentSlatState).onGet(this.getCurrentSlatState.bind(this));
    this.slatsService.getCharacteristic(C.CurrentTiltAngle)
      .setProps({ minValue: -90, maxValue: 90, minStep: TILT_STEP });
    this.slatsService.getCharacteristic(C.TargetTiltAngle)
      .setProps({ minValue: -90, maxValue: 90, minStep: TILT_STEP })
      .onGet(this.getTargetTiltAngle.bind(this))
      .onSet(this.setTargetTiltAngle.bind(this));

    this.syncVaneCharacteristics(this.currentStatus?.airDirection ?? 'auto');
    this.linkSecondaryService(this.slatsService);

    if (!existing) {
      this.publishStructureChange();
    }
    this.platform.log.debug(`Added Slats (vane) service for ${this.accessory.displayName}`);
  }

  private removeSlatsService(): void {
    const existing = this.accessory.getService(this.platform.Service.Slats);
    if (existing) {
      this.accessory.removeService(existing);
      this.publishStructureChange();
    }
    this.slatsService = null;
  }

  /**
   * Indoor humidity, as its own service.
   *
   * Thermostat carried CurrentRelativeHumidity as an optional characteristic;
   * HeaterCooler does not, so the reading needs a HumiditySensor service. Added
   * lazily on the first non-null reading, exactly as before — only sensor-equipped
   * units report it, and the value is cloud-sourced (the local status has no
   * humidity field).
   */
  private setupHumidityService(): void {
    if (this.humidityService) {
      return;
    }
    const existing = this.accessory.getService(this.platform.Service.HumiditySensor);
    const name = `${this.accessory.context.device.displayName} Humidity`;

    this.humidityService =
      existing || this.accessory.addService(this.platform.Service.HumiditySensor, name);
    this.humidityService.setCharacteristic(this.platform.Characteristic.Name, name);
    this.humidityService.getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
      .onGet(this.getCurrentRelativeHumidity.bind(this));
    this.linkSecondaryService(this.humidityService);

    if (!existing) {
      this.publishStructureChange();
    }
  }

  async getCurrentTemperature(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    // Never block on API calls - return cached or default value immediately
    if (!this.currentStatus) {
      // A sensor_update can land before the first device_update, and a real
      // reading beats the placeholder.
      if (this.sensorReadingFresh() && this.sensorTemp !== null) {
        return this.sensorTemp;
      }
      this.platform.log.debug('No status available yet for getCurrentTemperature, returning default');
      return 20; // Default fallback temperature
    }

    const temp = this.currentStatus.roomTemp;
    if (temp === undefined || temp === null || isNaN(temp)) {
      // Only warn if we've received valid updates before (not during initial state)
      if (this.hasReceivedValidUpdate) {
        this.platform.log.warn(`Invalid roomTemp value for ${this.accessory.displayName}:`, temp);
      }
      return 20; // Default fallback temperature
    }

    this.platform.log.debug(`HomeKit get current temp for ${this.accessory.displayName}: ${temp}°C`);
    return temp;
  }

  // NOTE: getTargetTemperature / setTargetTemperature are deliberately gone.
  // HeaterCooler has no TargetTemperature characteristic; the heating and
  // cooling thresholds below are the setpoint controls in every mode. Removing
  // the second writer is what structurally fixes upstream's AUTO band collapse
  // (PR #23): there is no longer a characteristic that writes both spHeat and
  // spCool from one value, so a scene re-sending a captured target cannot
  // flatten the band no matter what order HomeKit dispatches the burst in.

  // ---- Setpoints ----------------------------------------------------------
  // On HeaterCooler these two are the setpoint controls in EVERY mode, not just
  // AUTO: the Home app shows the heating threshold in HEAT, the cooling
  // threshold in COOL, and both handles as a range in AUTO. spHeat is the
  // low/heat bound, spCool the high/cool bound (these units have no spAuto).

  async getHeatingThresholdTemperature(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    return this.getThresholdTemperature('spHeat', 20);
  }

  async getCoolingThresholdTemperature(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    return this.getThresholdTemperature('spCool', 24);
  }

  private getThresholdTemperature(field: 'spHeat' | 'spCool', fallback: number): number {
    if (!this.currentStatus) {
      return fallback;
    }
    const v = this.currentStatus[field];
    if (v === undefined || v === null || isNaN(v)) {
      return fallback;
    }
    return v;
  }

  async setHeatingThresholdTemperature(value: CharacteristicValue) {
    await this.setThresholdTemperature('spHeat', this.quantize('spHeat', value as number));
  }

  async setCoolingThresholdTemperature(value: CharacteristicValue) {
    await this.setThresholdTemperature('spCool', this.quantize('spCool', value as number));
  }

  /**
   * After a setpoint write lands, read the unit back and publish what it ACTUALLY
   * stored rather than what we asked for.
   *
   * Every success path in this class used to echo the requested value straight to
   * HomeKit, so the tile showed our intent, not the device's state. That is fine
   * while the two agree and quietly wrong when they don't — a value clamped to the
   * unit's own limit, or a write the adapter accepted with HTTP 200 and ignored,
   * both leave the Home app confidently displaying a number the hardware never
   * took. Cheap to close: one extra local read, and only when local control is on.
   *
   * Deliberately fire-and-forget — the setter has already returned to HomeKit and
   * the periodic poll remains the real backstop, so a failed reconcile is a no-op.
   */
  private scheduleSetpointReconcile(field: 'spHeat' | 'spCool'): void {
    const local = this.platform.localClient;
    if (!local || !local.hasLocal(this.deviceSerial)) {
      return; // cloud-only: the next poll reconciles, ~7-10s behind.
    }

    // Which write this reconcile belongs to. A later write on the same field makes
    // this one worthless, and worse than worthless: two ordinary steps 2s apart
    // (22 -> 22.5 -> 23, observed live 2026-08-20) scheduled two reconciles, and
    // the FIRST one read the adapter before it had applied the second write. It
    // found 22.5, published it over the 23 already on the tile, and the second
    // reconcile then put 23 back — a visible bounce on the value the user had just
    // set, plus two contradictory log lines blaming the device for holding a value
    // nobody had asked it to keep any more.
    //
    // The write path already tracks this (setpointWriteGen, via holdSetpointWrite);
    // the reconcile simply was not participating. Note the generation is bumped at
    // the START of a write, so a write still in its hold already supersedes this.
    const gen = this.setpointWriteGen.get(field);

    setTimeout(() => {
      void (async () => {
        try {
          if (this.setpointWriteGen.get(field) !== gen) {
            return; // a newer write owns this field; its own reconcile is the authority
          }
          const status = await local.getStatus(this.deviceSerial);
          const actual = status?.[field];
          if (typeof actual !== 'number' || isNaN(actual)) {
            return;
          }
          const requested = this.currentStatus?.[field];
          // Round both to the device's 0.1 resolution before comparing, so IEEE
          // dirt (22.200001 vs 22.2) is not reported as a disagreement.
          const differs = typeof requested !== 'number' ||
            Math.round(actual * 10) !== Math.round(requested * 10);

          if (differs) {
            this.platform.log.info(
              `[SETPOINT] ${this.accessory.displayName}: device holds ${field}=${actual}°C ` +
              `(${cToF(actual).toFixed(1)}°F), we asked for ${requested}°C — publishing the device's value`,
            );
          }
          if (this.currentStatus) {
            this.currentStatus[field] = actual;
          }
          this.service.updateCharacteristic(
            field === 'spHeat'
              ? this.platform.Characteristic.HeatingThresholdTemperature
              : this.platform.Characteristic.CoolingThresholdTemperature,
            actual,
          );
        } catch {
          // Unreachable adapter mid-reconcile; the poll will catch up.
        }
      })();
    }, this.SETPOINT_RECONCILE_MS);
  }

  /**
   * Snap an inbound setpoint onto the Fahrenheit grid, inside this unit's range.
   *
   * This is the single place quantization happens, and it has to be here rather
   * than in the transport: HAP applies a characteristic's `minStep` only on the
   * OUTBOUND path (validateUserInput). The inbound controller write goes through
   * validateClientSuppliedValue, which range-checks and hands back the float
   * verbatim — so the 0.1 step upstream relied on never constrained what HomeKit
   * actually sent. Upstream then rounded on the LAN transport only, never on the
   * cloud path, so the very same tap stored a different value depending on which
   * transport won the race.
   */
  private quantize(field: 'spHeat' | 'spCool', temp: number): number {
    const { min, max } = this.setpointRange(field);
    // Quantize onto the grid of the unit actually being READ. The °F path keeps the
    // degree the Home app shows back equal to the one picked; for a Celsius reader
    // it only moves the setpoint — 22.5 has no whole °F and is stored as 23.0 (under
    // the 0.1°C grid it replaced, 22.0 was stored as 22.3 and shown as 22.5). The
    // displayed unit comes from the account preference (see V2Inventory.celsius) and
    // follows a manual flip in HomeKit, so the grid always matches what the user sees.
    const celsius = this.accessory.context.displayUnits === 'C';
    const q = celsius
      ? quantizeSetpointInRangeCelsius(temp, min, max)
      : quantizeSetpointInRange(temp, min, max);
    if (q !== temp) {
      this.platform.log.debug(
        `[SETPOINT] ${this.accessory.displayName}: ${temp}°C -> ${q}°C `
        + (celsius
          ? '(snapped to the 0.5°C grid the Home app displays)'
          : `(${cToF(q).toFixed(0)}°F, snapped to the whole-°F grid)`),
      );
    }
    return q;
  }

  /**
   * The range a threshold is quantized into — and, since the AUTO band rule pushes
   * one edge on the other's behalf, the range that pushed edge must stay inside.
   * One definition for both, or the rule could push an edge somewhere quantize()
   * would never let the user put it.
   */
  private setpointRange(field: 'spHeat' | 'spCool'): { min: number; max: number } {
    return this.deviceProfile ? thresholdRange(this.deviceProfile, field) : { min: 10, max: 35 };
  }

  /**
   * Apply the vendor's minimum AUTO band to a write that is about to be sent.
   *
   * WHEN this runs is the entire safety argument, so it is spelled out. It runs after
   * holdSetpointWrite, never before. Every threshold writer registers its value in
   * setpointPending synchronously, before its first await; HomeKit dispatches a
   * scene's characteristics concurrently; so by the time any writer is past its
   * 1.5 s hold, every edge the same burst is changing is visible here. The decision
   * is taken against that PENDING value of the other edge, not the cached one.
   *
   * Taken against the cached value instead, a scene would be clamped against a
   * stale edge: moving 21/22.5 to 23/26, the heating writer would see cooling at the
   * old 22.5, push it to 24.5 — and if that landed after the cooling writer's 26,
   * the scene would end at 23/24.5. That is the upstream AUTO band collapse (PR #23)
   * by another road, and it is pinned by test/auto-band.test.ts.
   *
   * "The edge that moved" falls out of the same map: a value HomeKit merely
   * re-asserts is returned early, before registration (the redundant-write check
   * above), so an edge present in setpointPending is one that is actually changing.
   * The Home app sends both handles on every drag; only the dragged one is pending.
   *
   * Only a lone move pushes the other edge. When both moved, the other edge's writer
   * is past its own hold too, computing the same band from the same map, and sends
   * its own field. A cross-push there would carry the very value that writer is
   * about to send — harmless, but a second command on an adapter that takes about
   * one connection at a time, which is the economy 2.3.1 fought for. Pinned by the
   * one-field-per-command assertion in test/auto-band.test.ts.
   *
   * AUTO only, which is where the vendor app shows a band at all. Enforcing it in
   * every mode looked safer and is not: in the single-setpoint modes the other edge
   * is invisible, so a push rewrites a setting the user cannot see. Setting a dry
   * target of 24 against a stored heating 23 would have moved heating to 22.5 —
   * found by test/dry-setpoint.test.ts, whose fixture is a real account's 23/25 —
   * and the user would have met it the next winter. The price of the restriction,
   * stated rather than hidden: a band left narrow or inverted from a single-setpoint
   * mode (heating raised to 25 against cooling at 24) is not corrected on entering
   * AUTO, only the first time an edge moves there.
   *
   * "In AUTO" is the unit's current mode. noteModeIntent records only an off, and it
   * is not extended for this: it carries one of the hardest-won invariants in the
   * file. So a scene that switches to AUTO and sets a narrow band in one burst may
   * find the mode not yet applied when its thresholds clear their hold. The rule
   * then simply does not fire — the band stays what the scene asked for, which is
   * today's behaviour — never a wrong value.
   */
  private keepAutoBand(field: 'spHeat' | 'spCool', temp: number): {
    own: number;
    pushed?: { field: 'spHeat' | 'spCool'; value: number };
  } {
    if (!this.currentStatus || !this.isAutoMode(this.currentStatus.operationMode)) {
      return { own: temp };
    }
    const other: 'spHeat' | 'spCool' = field === 'spHeat' ? 'spCool' : 'spHeat';
    const otherPending = this.setpointPending.get(other);
    const otherValue = otherPending ?? this.currentStatus[other];
    if (typeof otherValue !== 'number' || Number.isNaN(otherValue)) {
      return { own: temp }; // nothing to measure the band against yet
    }
    const moved = otherPending !== undefined ? 'both' : field;
    const kept = enforceAutoBand(
      field === 'spHeat'
        ? { spHeat: temp, spCool: otherValue }
        : { spHeat: otherValue, spCool: temp },
      moved,
      this.accessory.context.displayUnits === 'C',
      this.setpointRange('spHeat'),
      this.setpointRange('spCool'),
    );
    const pushed = moved !== 'both' && !sameSetpoint(kept[other], otherValue)
      ? { field: other, value: kept[other] }
      : undefined;
    return { own: kept[field], pushed };
  }

  /**
   * Write one edge of the AUTO setpoint band. HomeKit pushes these when the user
   * drags the range handles in AUTO: spHeat is the low/heat bound, spCool the
   * high/cool bound. Mirrors setTargetTemperature — same powered-off guard (the
   * v3 API 400s a bare setpoint on an off unit, see 1.5.2), optimistic echo, and
   * revert-on-failure. spHeat/spCool are always the per-mode setpoints, so this
   * is safe even on the rare out-of-AUTO write.
   */
  private async setThresholdTemperature(field: 'spHeat' | 'spCool', temp: number): Promise<void> {
    const characteristic = field === 'spHeat'
      ? this.platform.Characteristic.HeatingThresholdTemperature
      : this.platform.Characteristic.CoolingThresholdTemperature;
    // Not "AUTO …": this handler serves the threshold in every mode, and the old
    // label read as if the unit were in AUTO while it was heating.
    const label = field === 'spHeat' ? 'HEAT SP' : 'COOL SP';
    const fallback = field === 'spHeat' ? 20 : 24;

    const tempF = (temp * 9 / 5) + 32;
    this.platform.log.info(
      `[${label}] ${this.accessory.displayName}: HomeKit sent ${temp.toFixed(1)}°C (${tempF.toFixed(1)}°F)`,
    );

    // No cached status is NOT a reason to drop the write. These two thresholds are
    // the only setpoint controls on HeaterCooler, in every mode, and the transport
    // needs no cached state to carry one — while HomeKit has already accepted the
    // value, so bailing out left the tile showing a setpoint the unit never
    // received. The window is wide in local-only mode, where nothing but the local
    // poll (15s, and never at all if the unit was unreachable at startup) fills
    // the cache. Every cache write below is therefore conditional, and
    // shouldSuppressSetpoint() already answers false on a null status.

    // An off IN FLIGHT is decided here, synchronously, because that is the whole
    // point of the 1.7.2 fix: a setpoint dispatched alongside an "AC off" must not
    // trail it to the adapter, where a bare mode-less write revives the unit.
    //
    // A unit that is MERELY off is deliberately NOT decided here. It is decided
    // after the hold below, by the same predicate, which reaches the same answer
    // 1.5s later — with one exception, and the exception is the reason this guard
    // was wrong: HomeKit dispatches every characteristic of one write request
    // concurrently, and setActive marks the unit on only AFTER its command
    // resolves. So an "AC on at 22" scene, which pushes Active together with the
    // captured setpoints, had every setpoint read `power === 0` and get cached and
    // echoed while only the mode reached the unit. The unit then ran at its old
    // setpoint while the Home app showed the requested one, until a poll snapped
    // the tile back. No error, no revert — the command was simply lost.
    //
    // This is the exact mirror of the 1.7.2 off-scene bug, and the mode writer
    // already draws the line in the right place ("picking a mode on a unit that is
    // merely off is how a user turns it back on"). Deferring to the post-hold
    // check keeps every protection: a genuinely idle unit is still suppressed
    // there, so a bare setpoint still cannot revive it, and if the concurrent on
    // command FAILS the cache stays `power: 0` and the setpoint is suppressed too.
    if (this.offInFlight()) {
      this.platform.log.debug(
        `[${label}] ${this.accessory.displayName}: an off is in flight — caching ${temp}°C without sending`,
      );
      if (this.currentStatus) {
        this.currentStatus[field] = temp;
      }
      this.service.updateCharacteristic(characteristic, temp);
      return;
    }

    // HomeKit re-asserting the value the unit already holds is not a change, and it
    // arrives constantly. The Homebridge UI's AUTO control is a RANGE slider bound
    // to both handles at once, so it writes spHeat AND spCool on every adjustment
    // of either — and it feeds our echo back into its own model, which writes them
    // again. Measured 2026-08-22 against three simulated units: one drag of the
    // cooling handle produced 14 commands, half of them re-asserting an spHeat that
    // had not moved, still arriving in pairs every two seconds after the user had
    // stopped touching it.
    //
    // Nothing is echoed either, deliberately: HomeKit already holds this exact
    // value — it is the one it just sent — so an update would only re-enter the
    // loop we are leaving. A value that differs, in either direction, still writes.
    // The comparison is against the cached device state, which a local poll
    // refreshes every 15s, so a setpoint changed on the wall remote is seen and a
    // matching HomeKit write is not mistaken for a no-op.
    if (this.currentStatus && this.currentStatus[field] === temp) {
      this.platform.log.debug(
        `[${label}] ${this.accessory.displayName}: already at ${temp}°C — nothing to send`,
      );
      return;
    }

    const commands: { spHeat?: number; spCool?: number } = {};
    commands[field] = temp;

    // Arm the poll guard NOW, not after the command succeeds. Everything below
    // this line takes time — the hold alone is 1.5s — and a poll landing in that
    // window carries the value HomeKit is in the middle of replacing.
    this.setpointPending.set(field, temp);
    this.setpointWriteAt.set(field, Date.now());

    // Hold briefly so an "AC off" dispatched alongside this handle wins
    // regardless of order (see setpointWriteGen). Keyed per field so the two
    // AUTO handles don't supersede each other.
    const hold = await this.holdSetpointWrite(field);
    if (hold === 'superseded') {
      return;
    }
    if (hold === 'suppressed') {
      // The value is cached below, so currentStatus carries it from here on and
      // the pending entry has nothing left to protect.
      this.setpointPending.delete(field);
      this.platform.log.debug(
        `[${label}] ${this.accessory.displayName}: unit turned off while held — caching ${temp}°C without sending`,
      );
      if (this.currentStatus) {
        this.currentStatus[field] = temp;
      }
      this.service.updateCharacteristic(characteristic, temp);
      return;
    }

    // The vendor's minimum AUTO band. Here, after the hold and not before, because
    // only now is every edge of a concurrent burst visible — see keepAutoBand.
    const { own, pushed } = this.keepAutoBand(field, temp);
    if (!sameSetpoint(own, temp)) {
      // Only at a range limit: the other edge had nowhere to go, so this one yields.
      this.platform.log.info(
        `[${label}] ${this.accessory.displayName}: ${temp}°C leaves no room for a `
        + `${MIN_AUTO_BAND_C}°C AUTO band within the unit's range — sending ${own}°C`,
      );
      commands[field] = own;
      this.setpointPending.set(field, own);
    }
    const pushedCharacteristic = pushed?.field === 'spHeat'
      ? this.platform.Characteristic.HeatingThresholdTemperature
      : this.platform.Characteristic.CoolingThresholdTemperature;
    if (pushed) {
      this.platform.log.info(
        `[${label}] ${this.accessory.displayName}: keeping the ${MIN_AUTO_BAND_C}°C AUTO band — `
        + `${pushed.field === 'spHeat' ? 'heating' : 'cooling'} edge moves to ${pushed.value}°C`,
      );
      commands[pushed.field] = pushed.value;
      // Guard the pushed edge exactly as the moved one is guarded: a poll landing
      // before the adapter applies it would otherwise snap the tile back to the old
      // value for one cycle — the bounce 2.3.1 removed for the moved edge.
      this.setpointPending.set(pushed.field, pushed.value);
      this.setpointWriteAt.set(pushed.field, Date.now());
    }

    const success = await this.sendDeviceCommand(commands);

    if (success) {
      this.platform.log.info(`[${label}] ${this.accessory.displayName}: Command accepted by API`);
      if (this.currentStatus) {
        this.currentStatus[field] = own;
      }
      this.setpointWriteAt.set(field, Date.now());
      // currentStatus now carries the value, so the pending entry is redundant —
      // and must go, or a later poll would be measured against a stale intent.
      this.setpointPending.delete(field);
      this.service.updateCharacteristic(characteristic, own);
      if (pushed) {
        if (this.currentStatus) {
          this.currentStatus[pushed.field] = pushed.value;
        }
        this.setpointWriteAt.set(pushed.field, Date.now());
        this.setpointPending.delete(pushed.field);
        // HomeKit never asked for this edge to move, so unlike the moved edge it has
        // to be told — or the tile keeps a handle the unit no longer has.
        this.service.updateCharacteristic(pushedCharacteristic, pushed.value);
        // Deliberately NOT reconciled on its own. Each reconcile is a full status
        // read over the LAN, and this one would duplicate the moved edge's, a moment
        // later, on an adapter that takes about one connection at a time. The next
        // regular poll confirms the pushed edge within 15 s, and setpointWriteAt
        // keeps a lagging read off it until then. Pinned in test/auto-band.test.ts.
      }
      // Then confirm against the device rather than trusting our own echo.
      this.scheduleSetpointReconcile(field);
      // Mirror a HomeKit-driven AUTO-handle change to any followers immediately.
      this.notifyStatusListeners();
    } else {
      this.platform.log.error(`[${label}] ${this.accessory.displayName}: Failed to set ${field} to ${own}`);
      // Nothing to protect: the device never took the value, and holding it over a
      // poll would hide the unit's real state behind a write that failed.
      this.setpointPending.delete(field);
      this.setpointWriteAt.delete(field);
      if (pushed) {
        // The pushed edge rode the same command, so it failed with it. Its tile was
        // never updated, so there is nothing to revert — only the guard to drop.
        this.setpointPending.delete(pushed.field);
        this.setpointWriteAt.delete(pushed.field);
      }
      // Revert the handle to the actual device state
      setTimeout(() => {
        this.service.updateCharacteristic(characteristic, this.getThresholdTemperature(field, fallback));
      }, 100);
      this.failIfNothingToRevert(`setting ${field}`);
    }
  }


  // ---- Device mirroring (target side) -------------------------------------
  // Driven by the MirrorController when a source unit changes. Reconstructs a
  // single atomic command from the source's desired state, clamped to this unit's
  // own limits — one combined command, so the 1.7.2 trailing-setpoint race cannot
  // recur.

  /**
   * Clamp a setpoint to this unit's supported range for a mode (no-op until profile
   * loads), then to the user's cap for that FIELD. The field is a parameter because
   * in AUTO both setpoints share the `auto` bounds, and only the field says which cap
   * applies — spHeat's ceiling must not clamp spCool.
   */
  private clampSetpoint(value: number, mode: 'heat' | 'cool' | 'auto', field: 'spHeat' | 'spCool'): number {
    if (typeof value !== 'number' || isNaN(value) || !this.deviceProfile) {
      return value;
    }
    const capped = capRange({
      min: this.deviceProfile.minimumSetPoints[mode],
      max: this.deviceProfile.maximumSetPoints[mode],
    }, field, this.deviceProfile);
    const min = capped.min;
    const max = capped.max;
    // Go through the quantizer rather than clamping to the raw bound. The bounds
    // are not generally whole °F (the real profile range 16-31°C is 60.8-87.8°F),
    // so returning one directly would store an off-grid value and put the mirror
    // target a whole displayed degree away from its source. quantizeSetpointInRange
    // clamps by stepping along the °F grid into the range instead. A value already
    // inside the range still gets snapped, which is right: a source running an
    // off-grid setpoint should not propagate that off the grid.
    return quantizeSetpointInRange(
      value,
      typeof min === 'number' ? min : 10,
      typeof max === 'number' ? max : 35,
    );
  }

  /** Collapse a raw source mode to a command mode (autoHeat/autoCool → auto, off if powered off). */
  private normalizeMirrorMode(desired: MirrorState): 'off' | 'heat' | 'cool' | 'auto' | 'dry' | 'vent' {
    if (desired.power === 0 || desired.operationMode === 'off') {
      return 'off';
    }
    const m = desired.operationMode;
    if (m.startsWith('auto')) {
      return 'auto';
    }
    if (m === 'heat' || m === 'cool' || m === 'dry' || m === 'vent') {
      return m;
    }
    return 'off';
  }

  /**
   * Apply a source unit's state to this (target) unit. One combined command
   * (mode + mode-appropriate setpoint(s) + fan), clamped to this unit's range and
   * guarded against modes it can't do. Sends via the normal local-first path.
   */
  public async applyMirror(desired: MirrorState): Promise<void> {
    const mode = this.normalizeMirrorMode(desired);

    if (mode === 'dry' && this.deviceProfile && !this.deviceProfile.hasModeDry) {
      this.platform.log.warn(`[MIRROR] ${this.accessory.displayName}: target has no dry mode — skipping`);
      return;
    }
    if (mode === 'vent' && this.deviceProfile && !this.deviceProfile.hasModeVent) {
      this.platform.log.warn(`[MIRROR] ${this.accessory.displayName}: target has no vent mode — skipping`);
      return;
    }
    // The adapter answers 200 to a mode the unit cannot do and ignores it, so the
    // echo below would show a cooling-only target heating. Ported from upstream 7c7e752.
    if ((mode === 'heat' || mode === 'auto') && this.deviceProfile && !this.deviceProfile.hasModeHeat) {
      this.platform.log.warn(`[MIRROR] ${this.accessory.displayName}: target cannot heat — skipping ${mode}`);
      return;
    }

    const commands: Commands = {};
    const fan = desired.fanSpeed;
    switch (mode) {
      case 'off':
        commands.operationMode = 'off';
        break;
      case 'heat':
        commands.operationMode = 'heat';
        commands.spHeat = this.clampSetpoint(desired.spHeat, 'heat', 'spHeat');
        if (fan) {
          commands.fanSpeedRaw = fan;
        }
        break;
      case 'cool':
        commands.operationMode = 'cool';
        commands.spCool = this.clampSetpoint(desired.spCool, 'cool', 'spCool');
        if (fan) {
          commands.fanSpeedRaw = fan;
        }
        break;
      case 'auto':
        commands.operationMode = 'auto';
        commands.spHeat = this.clampSetpoint(desired.spHeat, 'auto', 'spHeat');
        commands.spCool = this.clampSetpoint(desired.spCool, 'auto', 'spCool');
        if (fan) {
          commands.fanSpeedRaw = fan;
        }
        break;
      case 'dry':
        commands.operationMode = 'dry';
        commands.power = 1;
        if (this.dryUsesSetpoint()) {
          commands.spCool = this.clampSetpoint(desired.spCool, 'cool', 'spCool');
        }
        if (fan) {
          commands.fanSpeedRaw = fan;
        }
        break;
      case 'vent':
        commands.operationMode = 'vent';
        commands.power = 1;
        if (fan) {
          commands.fanSpeedRaw = fan;
        }
        break;
    }

    this.platform.log.info(`[MIRROR] ${this.accessory.displayName}: applying ${JSON.stringify(commands)}`);
    this.noteModeIntent(commands.operationMode!);

    const success = await this.sendDeviceCommand(commands);
    if (!success) {
      this.platform.log.error(`[MIRROR] ${this.accessory.displayName}: mirror command failed`);
      return;
    }

    // Optimistic echo so the tile reflects the mirror immediately; the next poll
    // reconciles authoritatively.
    if (this.currentStatus) {
      this.currentStatus.operationMode = commands.operationMode!;
      this.currentStatus.power = commands.operationMode === 'off' ? 0 : 1;
      if (commands.spHeat !== undefined) {
        this.currentStatus.spHeat = commands.spHeat;
      }
      if (commands.spCool !== undefined) {
        this.currentStatus.spCool = commands.spCool;
      }
      // Only what was sent: an off mirror carries no fan, and caching the source's
      // speed here would show — and pass on in the next mirror signature — a speed
      // this unit was never given. Ported from upstream 2845c0e.
      if (commands.fanSpeedRaw) {
        this.currentStatus.fanSpeed = commands.fanSpeedRaw;
      }

      this.refreshClimateCharacteristics();
      // Echo the setpoints through the thresholds — the mirrored value lands on
      // whichever edge(s) the source actually changed.
      if (commands.spHeat !== undefined) {
        this.service.updateCharacteristic(
          this.platform.Characteristic.HeatingThresholdTemperature, commands.spHeat);
      }
      if (commands.spCool !== undefined) {
        this.service.updateCharacteristic(
          this.platform.Characteristic.CoolingThresholdTemperature, commands.spCool);
      }
      if (commands.fanSpeedRaw) {
        this.syncFanCharacteristics(commands.fanSpeedRaw);
      }
      if (this.dryService) {
        this.dryService.updateCharacteristic(
          this.platform.Characteristic.On,
          this.isDryActive(this.currentStatus),
        );
      }
      if (this.fanOnlyService) {
        this.fanOnlyService.updateCharacteristic(
          this.platform.Characteristic.On,
          this.isFanOnlyActive(this.currentStatus),
        );
      }
    }
  }

  /**
   * Cached only, like every other getter here.
   *
   * This used to fetch GET /devices/{serial}/status on a cold cache and assign the
   * result into this.currentStatus. That payload is the CONNECTION status — the
   * same one getDeviceCryptoSerial reads — and it carries no `operationMode`, so
   * the assignment left a half-populated cache behind. mapToTargetHeaterCoolerState
   * calls isAutoMode(status.operationMode), which is `operationMode.startsWith`, so
   * the very next getTargetHeaterCoolerState threw a TypeError and HomeKit showed
   * the accessory as No Response. Verified by assigning that payload shape and
   * calling the three getters: Active and CurrentHeaterCoolerState survive,
   * TargetHeaterCoolerState throws.
   *
   * Streaming, the cloud poll and the local poll all populate humidity, and the
   * HumiditySensor service is normally created by the first reading that carries
   * one. The cold-cache read is reachable only for a service restored from the
   * accessory cache before the first update lands, where 0 is what the old code
   * returned anyway whenever the fetch came back empty.
   */
  async getCurrentRelativeHumidity(): Promise<CharacteristicValue> {
    this.failIfUnreachable();
    const humidity = this.currentStatus?.humidity || 0;
    this.platform.log.debug('Get CurrentRelativeHumidity:', humidity);
    return humidity;
  }

  destroy() {
    // Unsubscribe from streaming updates
    this.kumoAPI.unsubscribeFromDevice(this.deviceSerial);
    this.platform.log.debug(`Unsubscribed from streaming updates for ${this.deviceSerial}`);

    // Note: No per-device polling timer to clean up
    // Polling is handled at the platform level
  }
}
