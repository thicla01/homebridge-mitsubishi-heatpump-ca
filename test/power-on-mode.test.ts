// A bare "on" returns the unit to the mode it was last on in.
//
// HomeKit's Active=1 carries no mode, and an off unit reports `mode: 'off'`, so the
// cached status cannot say what to come back as. Until this was fixed every "turn
// on" to Siri, every scene or automation that only powers the unit on, and the fan
// tile's ON brought an off unit up in AUTO, whatever it had been doing.
//
// Measured on a GX15 on 2026-11-29, under cloudRegion "ca": a unit in Cool, turned
// off and on again by Siri, logged `[ACTIVE] HomeKit sent ON -> mode auto` and came
// back in Auto. With both setpoints at 22 °C its heating setpoint then read 20.5 —
// lowered on the unit's side, not by this plugin, to keep the 1.5 °C band AUTO
// requires — and back in Heat it heated to 20.5.
//
// The target shows the remembered mode while the unit is off, so what the picker
// displays is what a bare ON delivers. Upstream found that Home can send Active=1
// alone when the user picks the mode the tile already shows; on that GX15 the Home
// app sent the mode too, but the rule holds either way.
//
// Ported from upstream ukaratay/homebridge-mitsubishi-heatpump 7c7e752, which found
// it by reading homebridge-mitsubishi-comfort 36dae3e ("the fork turned every off
// unit on in AUTO"). The tests from "ours" down are this fork's: the LAN path, the
// adapter's AUTO prevention, the saved cache and transport latency.

import test from 'node:test';
import assert from 'node:assert';

import { KumoThermostatAccessory } from '../dist/accessory.js';
import type { Commands, DeviceProfile, Zone } from '../dist/settings.js';
import {
  Characteristic, Service, makeLog, makeAccessory, type FakeAccessory,
} from './helpers';

const SERIAL = 'TESTSERIAL001';

type ProfilePayload = Partial<DeviceProfile>;
type StreamCallback = (serial: string, data: Record<string, unknown>) => void;

function makeHarness(accessory: FakeAccessory = makeAccessory('Family Room'), latencyMs = 0) {
  const sent: Commands[] = [];
  let saves = 0;
  let lane: Promise<boolean> = Promise.resolve(true);
  let streamCb: StreamCallback | null = null;
  let profileCb: ((serial: string, profile: ProfilePayload) => void) | null = null;
  const platform = {
    Service, Characteristic, log: makeLog(),
    api: { updatePlatformAccessories() { saves++; } },
    kumoConfig: {},
  };
  const kumoAPI = {
    subscribeToDevice(_serial: string, cb: StreamCallback) { streamCb = cb; },
    onDeviceProfileUpdate(cb: (serial: string, profile: ProfilePayload) => void) { profileCb = cb; },
    sendCommand(_serial: string, commands: Commands) {
      if (latencyMs === 0) {
        sent.push(commands);
        return Promise.resolve(true);
      }
      // Transport latency and the per-device queue, recorded when the command LANDS
      // — what a scene race needs to be real (see off-guard-mode.test.ts).
      lane = lane
        .then(() => new Promise<void>((r) => setTimeout(r, latencyMs)))
        .then(() => {
          sent.push(commands);
          return true;
        });
      return lane;
    },
  };
  const handler = new KumoThermostatAccessory(
    platform as never, accessory as never, kumoAPI as never, 30,
  );
  return {
    handler, accessory, sent,
    saves: () => saves,
    heaterCooler: accessory.getService(Service.HeaterCooler)!,
    // A device_update as the cloud's stream delivers it.
    stream: (data: Record<string, unknown>) => streamCb!(SERIAL, {
      deviceSerial: SERIAL, roomTemp: 21, spHeat: 20, spCool: 24, power: 1, operationMode: 'heat',
      fanSpeed: 'auto', airDirection: 'auto', humidity: null, ...data,
    }),
    applyProfile: (p: ProfilePayload) => profileCb!(SERIAL, {
      minimumSetPoints: { cool: 16, heat: 10, auto: 16 },
      maximumSetPoints: { cool: 31, heat: 31, auto: 31 },
      hasModeHeat: true, hasModeDry: true, hasModeVent: true,
      hasVaneDir: true, hasVaneSwing: true, hasFanSpeedAuto: true,
      usesSetPointInDryMode: true,
      ...p,
    }),
  };
}

const zone = (over: Record<string, unknown> = {}): Zone => ({
  id: 'zone-1',
  adapter: {
    deviceSerial: SERIAL, rssi: -50, power: 1, operationMode: 'heat',
    fanSpeed: null, airDirection: null,
    roomTemp: 21, spCool: 24, spHeat: 20, spAuto: null, humidity: null,
    ...over,
  },
}) as unknown as Zone;

const OFF = { power: 0, operationMode: 'off' };
const Active = Characteristic.Active;
const Target = Characteristic.TargetHeaterCoolerState;

// ---- the mode a bare ON uses ------------------------------------------------

test('a unit last seen heating comes back in heat', async () => {
  const { handler, sent } = makeHarness();
  handler.updateFromZone(zone({ operationMode: 'heat' }));
  handler.updateFromZone(zone(OFF));          // turned off at the wall or in the vendor app

  await handler.setActive(Active.ACTIVE);

  assert.deepStrictEqual(sent, [{ operationMode: 'heat' }]);
});

test('a unit HomeKit itself turned off comes back in the mode it was in', async () => {
  for (const mode of ['heat', 'cool', 'autoHeat']) {
    const { handler, sent } = makeHarness();
    handler.updateFromZone(zone({ operationMode: mode }));

    await handler.setActive(Active.INACTIVE);
    await handler.setActive(Active.ACTIVE);

    // The cloud reports auto as autoHeat / autoCool but only accepts 'auto'.
    const expected = mode === 'autoHeat' ? 'auto' : mode;
    assert.deepStrictEqual(sent, [{ operationMode: 'off' }, { operationMode: expected }], mode);
  }
});

test('a mode chosen in HomeKit is remembered without waiting for the unit to report it', async () => {
  const { handler, sent } = makeHarness();
  handler.updateFromZone(zone({ operationMode: 'cool' }));

  await handler.setTargetHeaterCoolerState(Target.HEAT);
  handler.updateFromZone(zone(OFF));
  // Past the scene-burst window: an ON this close to a mode write is taken as
  // part of the same scene and dropped (see on-scene-mode-race.test.ts).
  await new Promise((resolve) => setTimeout(resolve, 1600));

  sent.length = 0;
  await handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(sent, [{ operationMode: 'heat' }]);
});

test('the fan tile turning an off unit on uses the same remembered mode', async () => {
  const { handler, sent } = makeHarness();
  handler.updateFromZone(zone({ operationMode: 'heat' }));
  handler.updateFromZone(zone(OFF));

  await handler.setFanActive(Active.ACTIVE);

  assert.deepStrictEqual(sent, [{ operationMode: 'heat' }]);
});

// ---- Dry and Fan-only are not remembered --------------------------------------

// The picker cannot show them: both read as COOL while they run. A unit last on
// in Dry that came back in Dry would show "Cool" on its off tile and deliver
// dehumidifying, which is the very mismatch this memory exists to remove. So they
// are excursions made with their own switches, and the tile returns to the heat,
// cool or auto from before them.
test('after Dry or Fan-only, a bare ON returns to the mode from before it', async () => {
  for (const excursion of ['dry', 'vent']) {
    const { handler, sent, heaterCooler } = makeHarness();
    handler.updateFromZone(zone({ operationMode: 'heat' }));
    handler.updateFromZone(zone({ operationMode: excursion }));
    handler.updateFromZone(zone(OFF));

    assert.strictEqual(heaterCooler.chars.get(Target)?.value, Target.HEAT, `${excursion}: the off tile shows Heat`);
    await handler.setActive(Active.ACTIVE);
    assert.deepStrictEqual(sent, [{ operationMode: 'heat' }], `${excursion}: and that is what it gets`);
  }
});

test('a unit only ever seen in Dry comes on in the default, which is what its tile shows', async () => {
  const { handler, sent, stream } = makeHarness();
  stream({ power: 1, operationMode: 'dry', previousOperationMode: 'dry' });
  stream({ ...OFF, previousOperationMode: 'dry' });

  assert.strictEqual(await handler.getTargetHeaterCoolerState(), Target.AUTO);
  await handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(sent, [{ operationMode: 'auto' }]);
});

// The memory is read as defensively as it is written: a value that is not heat,
// cool or auto (an earlier build of this branch stored Dry and Fan-only) is
// treated as nothing remembered.
test('a remembered Dry found in the accessory cache is not used', async () => {
  const accessory = makeAccessory('Family Room');
  (accessory.context as Record<string, unknown>).lastActiveMode = 'dry';
  const { handler, sent } = makeHarness(accessory);
  handler.updateFromZone(zone(OFF));

  assert.strictEqual(await handler.getTargetHeaterCoolerState(), Target.AUTO);
  await handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(sent, [{ operationMode: 'auto' }]);
});

// ---- a unit that cannot heat --------------------------------------------------

// The adapter answers HTTP 200 to a mode the unit cannot do and ignores it, so a
// remembered heat or auto would leave a cooling-only unit that a bare ON can no
// longer turn on, showing a mode outside the picker's valid values. The profile
// is applied when the memory is read, so it does not matter how the value got
// there: the unit's own memory, a mirror push, or a cache older than the profile.
test('a cooling-only unit never comes back in heat or auto', async () => {
  const seeded = makeHarness();
  seeded.stream({ ...OFF, previousOperationMode: 'autoCool' });
  seeded.applyProfile({ hasModeHeat: false });
  assert.strictEqual(await seeded.handler.getTargetHeaterCoolerState(), Target.COOL);
  await seeded.handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(seeded.sent, [{ operationMode: 'cool' }], 'seeded from the unit');

  const accessory = makeAccessory('Family Room');
  // Cached before the profile was known. The fake types only the fields it seeds.
  (accessory.context as Record<string, unknown>).lastActiveMode = 'heat';
  const cached = makeHarness(accessory);
  cached.applyProfile({ hasModeHeat: false });
  cached.handler.updateFromZone(zone(OFF));
  assert.strictEqual(await cached.handler.getTargetHeaterCoolerState(), Target.COOL);
  await cached.handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(cached.sent, [{ operationMode: 'cool' }], 'restored from the cache');
});

// ---- where the memory comes from -------------------------------------------

// The plugin may never have seen the unit on: a fresh install, or a cache that
// was cleared. The unit itself remembers, and device_update carries it.
test('with nothing remembered, the unit\'s own previousOperationMode is used', async () => {
  const { handler, sent, stream } = makeHarness();
  stream({ ...OFF, previousOperationMode: 'heat' });

  await handler.setActive(Active.ACTIVE);

  assert.deepStrictEqual(sent, [{ operationMode: 'heat' }]);
});

test('what the plugin saw the unit doing outranks the unit\'s older memory', async () => {
  const { handler, sent, stream } = makeHarness();
  stream({ power: 1, operationMode: 'cool' });
  stream({ ...OFF, previousOperationMode: 'heat' });

  await handler.setActive(Active.ACTIVE);

  assert.deepStrictEqual(sent, [{ operationMode: 'cool' }]);
});

// accessory.context is written with Homebridge's accessory cache, so the memory
// outlives the process.
test('the remembered mode survives a restart', async () => {
  const first = makeHarness();
  first.handler.updateFromZone(zone({ operationMode: 'heat' }));
  first.handler.updateFromZone(zone(OFF));

  const second = makeHarness(first.accessory);
  second.handler.updateFromZone(zone(OFF));
  await second.handler.setActive(Active.ACTIVE);

  assert.deepStrictEqual(second.sent, [{ operationMode: 'heat' }]);
});

test('with no history at all it is still AUTO, or COOL on a cooling-only unit', async () => {
  const both = makeHarness();
  both.handler.updateFromZone(zone(OFF));
  await both.handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(both.sent, [{ operationMode: 'auto' }]);

  const coolOnly = makeHarness();
  coolOnly.applyProfile({ hasModeHeat: false });
  coolOnly.handler.updateFromZone(zone(OFF));
  await coolOnly.handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(coolOnly.sent, [{ operationMode: 'cool' }]);
});

test('an off report never becomes the remembered mode', async () => {
  const { handler, sent, stream } = makeHarness();
  handler.updateFromZone(zone({ operationMode: 'heat' }));
  stream({ ...OFF, previousOperationMode: 'off' });
  handler.updateFromZone(zone(OFF));

  await handler.setActive(Active.ACTIVE);

  assert.deepStrictEqual(sent, [{ operationMode: 'heat' }]);
});

test('an off report that still names a mode does not replace the remembered one', async () => {
  // Only a unit that is ON says what it runs in. A status with power 0 beside a
  // lingering mode string is not that, whichever transport produced it.
  const { handler, accessory } = makeHarness();
  handler.updateFromZone(zone({ operationMode: 'heat' }));
  handler.updateFromZone(zone({ power: 0, operationMode: 'cool' }));

  assert.strictEqual((accessory.context as Record<string, unknown>).lastActiveMode, 'heat');
});

// ---- what the mode picker shows --------------------------------------------

// Home's picker offers Off / Heat / Cool / Auto and sends Active=1 ALONE when the
// user picks the mode the tile already shows. So an off unit has to show the mode
// a bare ON will really use, or picking that entry delivers something else.
test('an off unit shows the mode a bare ON will turn it on in', async () => {
  for (const [mode, shown] of [['heat', Target.HEAT], ['cool', Target.COOL], ['autoCool', Target.AUTO]] as const) {
    const { handler, sent, heaterCooler } = makeHarness();
    handler.updateFromZone(zone({ operationMode: mode }));
    handler.updateFromZone(zone(OFF));

    assert.strictEqual(await handler.getTargetHeaterCoolerState(), shown, `${mode}: read`);
    assert.strictEqual(heaterCooler.chars.get(Target)?.value, shown, `${mode}: pushed`);

    await handler.setActive(Active.ACTIVE);     // "picking" the entry already shown
    assert.strictEqual(await handler.getTargetHeaterCoolerState(), shown, `${mode}: and it holds`);
    assert.strictEqual(sent.length, 1);
  }
});

// The scene case is unchanged and pinned in on-scene-mode-race.test.ts; this is
// the control that the memory does not override an explicit choice.
test('a mode picked in the same request still wins over the remembered one', async () => {
  const { handler, sent } = makeHarness();
  handler.updateFromZone(zone({ operationMode: 'heat' }));
  handler.updateFromZone(zone(OFF));

  await Promise.all([
    handler.setActive(Active.ACTIVE),
    handler.setTargetHeaterCoolerState(Target.COOL),
  ]);

  assert.deepStrictEqual(sent, [{ operationMode: 'cool' }]);
});

// ---- ours ----------------------------------------------------------------

// Under cloudRegion "ca" nothing arrives by the stream: the LAN poll is the only
// source, and its status carries no previous mode at all.
test('the LAN poll remembers the mode too, with no stream and no seed', async () => {
  const { handler, sent } = makeHarness();
  const local = { roomTemp: 21, spHeat: 22, spCool: 22, fanSpeed: 'auto', airDirection: 'auto' };
  handler.updateFromLocal({ ...local, operationMode: 'heat', power: 1 });
  handler.updateFromLocal({ ...local, operationMode: 'off', power: 0 });

  assert.strictEqual(await handler.getTargetHeaterCoolerState(), Target.HEAT, 'the off tile shows Heat');
  await handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(sent, [{ operationMode: 'heat' }]);
});

test('a unit never seen running over the LAN still comes on in the default', async () => {
  // The honest limit of a memory with no seed: the first bare ON after a fresh
  // install, with the unit off, has nothing to go on.
  const { handler, sent } = makeHarness();
  handler.updateFromLocal({ roomTemp: 21, spHeat: 22, spCool: 22, operationMode: 'off', power: 0 });

  await handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(sent, [{ operationMode: 'auto' }]);
});

// The adapter's autoModePrevention hides AUTO from the picker (2.3.8). A remembered
// or default 'auto' would be a mode outside the picker's valid values, sent to a
// unit that answers 200 and ignores it.
test('a unit whose adapter prevents AUTO never comes back in auto', async () => {
  const accessory = makeAccessory('Family Room');
  (accessory.context as Record<string, unknown>).lastActiveMode = 'auto';
  const remembered = makeHarness(accessory);
  remembered.applyProfile({ hasModeAuto: false });
  remembered.handler.updateFromZone(zone(OFF));
  assert.strictEqual(await remembered.handler.getTargetHeaterCoolerState(), Target.COOL);
  await remembered.handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(remembered.sent, [{ operationMode: 'cool' }], 'a remembered auto is not used');

  const fresh = makeHarness();
  fresh.applyProfile({ hasModeAuto: false });
  fresh.handler.updateFromZone(zone(OFF));
  await fresh.handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(fresh.sent, [{ operationMode: 'cool' }], 'nor is the default');

  const heating = makeHarness();
  heating.applyProfile({ hasModeAuto: false });
  heating.handler.updateFromZone(zone({ operationMode: 'heat' }));
  heating.handler.updateFromZone(zone(OFF));
  await heating.handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(heating.sent, [{ operationMode: 'heat' }], 'heat is still remembered there');
});

// Homebridge writes the accessory cache only at a clean shutdown, or when asked.
// A mode that changed is therefore saved at once — and only then, because every
// poll comes through the same line.
test('the cache is asked to save when the remembered mode changes, not on every update', async () => {
  const { handler, saves, accessory } = makeHarness();
  handler.updateFromZone(zone({ operationMode: 'heat' }));
  const afterFirst = saves();
  assert.ok(afterFirst >= 1, 'the first mode seen is saved');
  assert.strictEqual((accessory.context as Record<string, unknown>).lastActiveMode, 'heat');

  for (let i = 0; i < 5; i++) {
    handler.updateFromZone(zone({ operationMode: 'heat', roomTemp: 21 + i / 2 }));
  }
  handler.updateFromZone(zone(OFF));
  assert.strictEqual(saves(), afterFirst, 'the same mode again, or an off, saves nothing');

  handler.updateFromZone(zone({ operationMode: 'cool' }));
  assert.strictEqual(saves(), afterFirst + 1, 'a new mode does');
});

test('a cache save that throws costs nothing but the save', async () => {
  // The mode is stored in the middle of applying a status, before anything is
  // pushed to HomeKit. processZoneUpdate catches whatever escapes — by abandoning
  // the update, which would leave the tile on the previous state. Homebridge
  // swallows its own disk errors when it writes the cache, so this is a backstop.
  const { handler, sent, stream, accessory, heaterCooler } = makeHarness();
  // The first status builds the accessory's services, which publishes it through
  // the same call; let that happen before the call starts failing.
  stream({ power: 1, operationMode: 'cool' });
  assert.strictEqual(heaterCooler.chars.get(Target)?.value, Target.COOL);
  const platform = (handler as unknown as { platform: { api: { updatePlatformAccessories: () => void } } }).platform;
  platform.api.updatePlatformAccessories = () => {
    throw new Error('disk full');
  };

  stream({ power: 1, operationMode: 'heat' });

  assert.strictEqual(heaterCooler.chars.get(Target)?.value, Target.HEAT,
    'the status that changed the mode still reaches the tile');
  assert.strictEqual((accessory.context as Record<string, unknown>).lastActiveMode, 'heat',
    'and the mode is remembered all the same');
  stream({ ...OFF });
  await handler.setActive(Active.ACTIVE);
  assert.deepStrictEqual(sent, [{ operationMode: 'heat' }]);
});

// The scene that was measured, with a real transport: "turn on" to Siri arrives as
// the climate tile's ON and the fan tile's ON together, on a unit that was heating.
test('with latency: Siri\'s "turn on" brings a unit that was heating back in heat, once', async () => {
  const { handler, sent } = makeHarness(makeAccessory('Salon'), 800);
  handler.updateFromZone(zone({ operationMode: 'heat', spHeat: 22, spCool: 22 }));
  await handler.setActive(Active.INACTIVE);
  await new Promise((resolve) => setTimeout(resolve, 4100)); // the off is no longer in flight

  await Promise.all([
    handler.setActive(Active.ACTIVE),
    handler.setFanActive(Active.ACTIVE),
  ]);

  assert.deepStrictEqual(sent, [{ operationMode: 'off' }, { operationMode: 'heat' }],
    'never the AUTO that lowered the heating setpoint to 20.5');
});
