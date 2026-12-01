// -----------------------------------------------------------------------------
// The integration end to end: a fake Gladys (SDK) in front of a fake Karotz.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateWidgetContent } from '@gladysassistant/integration-sdk';
import { HOST, MAC, createFakeKarotz, createTestApp, snapshotName } from './helpers/fakeKarotz.js';
import { describeError, speak } from '../src/commands.js';
import { ERROR_KINDS } from '../src/karotz/client.js';

const RABBIT = `ext:test-integration:karotz:${MAC}`;

const stateOf = (gladys, key) =>
  gladys.fake.states.findLast((s) => s.device_feature_external_id === `${RABBIT}:${key}`)?.state;

test('a reachable rabbit is discovered under its MAC address, its camera included', async () => {
  const { gladys } = await createTestApp();
  const devices = gladys.fake.discoveredDevices;
  // One device per rabbit: every widget setting offers one choice per rabbit.
  assert.deepEqual(
    devices.map((d) => d.external_id),
    [RABBIT],
  );
  const keys = devices[0].features.map((f) => f.external_id.split(':').pop());
  assert.ok(keys.includes('awake') && keys.includes('led-color') && keys.includes('ear-left'));
  const camera = devices[0].features.find((f) => f.category === 'camera');
  assert.equal(camera.external_id, `${RABBIT}:image`);
  // The stock OpenKarotz has no /cgi-bin/volume.
  assert.ok(!keys.includes('volume'));
  assert.equal(gladys.fake.connectionStatus.connected, true);
});

test('the volume feature appears on firmwares that have the endpoint', async () => {
  const { gladys } = await createTestApp({ karotz: createFakeKarotz({ hasVolume: true }) });
  const keys = gladys.fake.discoveredDevices[0].features.map((f) => f.external_id);
  assert.ok(keys.includes(`${RABBIT}:volume`));
});

test('the camera is optional', async () => {
  const { gladys } = await createTestApp({ config: { camera: false } });
  const [device] = gladys.fake.discoveredDevices;
  assert.equal(device.external_id, RABBIT);
  assert.ok(!device.features.some((f) => f.category === 'camera'));
});

test('states follow the status of the rabbit', async () => {
  const { gladys } = await createTestApp();
  assert.equal(stateOf(gladys, 'awake'), 1);
  assert.equal(stateOf(gladys, 'led'), 1);
  assert.equal(stateOf(gladys, 'led-color'), 0x00ff00);
  assert.equal(stateOf(gladys, 'storage-used'), 36);
  assert.equal(stateOf(gladys, 'rfid-tags'), 0);
  // No USB key: nothing published rather than a fake zero.
  assert.equal(stateOf(gladys, 'usb-used'), undefined);
});

test('an unreachable rabbit is reported, not discovered', async () => {
  const { gladys } = await createTestApp({ karotz: createFakeKarotz({ online: false }) });
  assert.deepEqual(gladys.fake.discoveredDevices, []);
  assert.equal(gladys.fake.connectionStatus.connected, false);
});

test('commands reach the rabbit and the confirmed state comes back', async () => {
  const { gladys, karotz } = await createTestApp();
  const device = { external_id: RABBIT };
  const set = (key, value) =>
    gladys.fake.setValue(device, { external_id: `${RABBIT}:${key}` }, value);

  assert.equal((await set('led-color', 0xff0000)).success, true);
  assert.equal(karotz.callsTo('leds').at(-1).params.color, 'FF0000');
  assert.equal(stateOf(gladys, 'led-color'), 0xff0000);

  // Off, then on again: back to the last color, not to black.
  await set('led', 0);
  assert.equal(karotz.ledColor, '000000');
  assert.equal(stateOf(gladys, 'led'), 0);
  await set('led', 1);
  assert.equal(karotz.ledColor, 'FF0000');

  await set('ear-left', 7);
  assert.deepEqual(karotz.callsTo('ears').at(-1).params, { left: '7', right: '0', noreset: '1' });
  assert.equal(stateOf(gladys, 'ear-left'), 7);

  await set('awake', 0);
  assert.equal(karotz.sleeping, true);
  assert.equal(stateOf(gladys, 'awake'), 0);
});

test('turning the LED back on restores its mode as well as its color', async () => {
  const karotz = createFakeKarotz({ ledColor: '21FF37', ledPulse: '1' });
  const { gladys } = await createTestApp({ karotz });
  const set = (key, value) =>
    gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:${key}` }, value);

  await set('led', 0);
  assert.equal(karotz.ledColor, '000000');
  await set('led', 1);
  assert.deepEqual(
    [karotz.ledColor, karotz.ledPulse],
    ['21FF37', '1'],
    'a pulsing LED pulses again',
  );

  await set('led-pulse', 0);
  await set('led', 0);
  await set('led', 1);
  assert.deepEqual(
    [karotz.ledColor, karotz.ledPulse],
    ['21FF37', '0'],
    'a steady one stays steady',
  );
});

test('the ears and the last LED are remembered across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'karotz-memory-'));
  const memoryFile = join(dir, 'memory.json');
  try {
    const karotz = createFakeKarotz({ ledColor: '21FF37', ledPulse: '1' });
    const first = await createTestApp({ karotz, options: { memoryFile } });
    await first.gladys.fake.setValue(
      { external_id: RABBIT },
      { external_id: `${RABBIT}:ear-left` },
      3,
    );
    await first.gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:led` }, 0);
    first.app.stopLoop();
    assert.deepEqual(JSON.parse(await readFile(memoryFile, 'utf8')).rabbits[MAC], {
      ears: { left: 3, right: 0 },
      led: { color: '21FF37', pulse: true },
    });

    // A new process: the rabbit still cannot tell where its ears are.
    const second = await createTestApp({ karotz, options: { memoryFile } });
    assert.equal(stateOf(second.gladys, 'ear-left'), 3);
    assert.equal(stateOf(second.gladys, 'ear-right'), 0);
    await second.gladys.fake.setValue(
      { external_id: RABBIT },
      { external_id: `${RABBIT}:ear-right` },
      12,
    );
    // The left ear stays where it was, instead of going back to 0.
    assert.deepEqual(karotz.callsTo('ears').at(-1).params, {
      left: '3',
      right: '12',
      noreset: '1',
    });
    await second.gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:led` }, 1);
    assert.deepEqual([karotz.ledColor, karotz.ledPulse], ['21FF37', '1']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a rabbit that misses one read is not declared unreachable', async () => {
  const { gladys, ctx, karotz } = await createTestApp();
  karotz.dropNext = 1;
  await ctx.readAll({ events: true });
  assert.equal(ctx.rabbits[0].online, true);
  assert.deepEqual(gladys.fake.sceneEvents, []);
});

test('a failed synthesis says so, even for a sentence the rabbit cached', async () => {
  const karotz = createFakeKarotz({ speechService: false });
  const { gladys } = await createTestApp({ karotz });
  const speak = async () =>
    JSON.stringify(await gladys.fake.sceneAction('speak', { rabbit: RABBIT, text: 'Bonjour' }));

  assert.match(await speak(), /"success":false.*did not produce the sentence/);
  // The second time Free Rabbits OS answers from its cache, in silence.
  assert.match(await speak(), /"success":false.*did not produce the sentence/);
  assert.deepEqual(
    karotz.callsTo('tts').map((call) => call.params.nocache),
    ['0', '0', '1'],
  );
});

const cardOf = async (gladys) => {
  const ack = await gladys.fake.widgetGet('karotz', {
    settings: { rabbit: RABBIT },
    language: 'fr',
  });
  assert.deepEqual(validateWidgetContent(ack.data.content), []);
  return ack.data.content;
};
const buttonsOf = (content) =>
  content.components.filter((c) => c.type === 'button').map((c) => c.action.key);

test('a failed synthesis points to the voice of Gladys, not to the web page', () => {
  const message = describeError({ kind: ERROR_KINDS.SPEECH_FAILED });
  assert.match(message.fr, /sa propre synthèse vocale n'a pas répondu/);
  assert.match(message.fr, /Parler sur une enceinte/);
  for (const text of Object.values(message)) {
    assert.doesNotMatch(text, /web|Internet/i);
    assert.ok(text.length <= 200, 'fits a toast');
  }
});

test('waking up from the widget: a toast, and the card keeps its buttons', async () => {
  const karotz = createFakeKarotz({ sleeping: true, delays: { wakeup: 200 } });
  const { gladys, ctx } = await createTestApp({
    karotz,
    options: { answerAfterMs: 20 },
  });

  const started = Date.now();
  const ack = await gladys.fake.widgetAction(
    'karotz',
    'wake',
    {},
    { settings: { rabbit: RABBIT }, values: {} },
  );
  assert.ok(Date.now() - started < 150, 'the action does not wait for the rabbit');
  assert.match(JSON.stringify(ack.data), /Le lapin se réveille/);
  const waking = await cardOf(gladys);
  assert.deepEqual(buttonsOf(waking), ['wake'], 'the card is the one of before, buttons included');
  assert.equal(waking.ttl_seconds, 10, 'asked again soon, even without a nudge');
  const firstButton = (content) => content.components.find((c) => c.type === 'button');
  assert.equal(firstButton(waking).icon, 'loader', 'the button keeps spinning until the end');

  // A click on the spinning button sends nothing more to the rabbit.
  const again = await gladys.fake.widgetAction(
    'karotz',
    'wake',
    {},
    { settings: { rabbit: RABBIT }, values: {} },
  );
  assert.match(JSON.stringify(again.data), /Le lapin se réveille/);
  assert.equal(karotz.callsTo('wakeup').length, 1);

  // The reading loop leaves a waking rabbit alone.
  const reads = karotz.callsTo('status').length;
  await ctx.readAll({ events: true });
  assert.equal(karotz.callsTo('status').length, reads);

  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(ctx.rabbits[0].status.sleeping, false);
  const awake = await cardOf(gladys);
  assert.deepEqual(buttonsOf(awake), ['sleep', 'mood', 'time', 'ears_random']);
  assert.equal(firstButton(awake).icon, 'moon');
});

test('the wake-up toast comes one second after the click, however long the rabbit takes', async () => {
  // A second is 100 ms here. A slow rabbit: answered at the second, not at its end.
  let karotz = createFakeKarotz({ sleeping: true, delays: { wakeup: 400 } });
  let { gladys } = await createTestApp({ karotz, options: { answerAfterMs: 100 } });
  let started = Date.now();
  let ack = await gladys.fake.widgetAction(
    'karotz',
    'wake',
    {},
    { settings: { rabbit: RABBIT }, values: {} },
  );
  let answeredAfter = Date.now() - started;
  assert.match(JSON.stringify(ack.data), /Le lapin se réveille/);
  assert.ok(answeredAfter >= 90 && answeredAfter < 300, `answered after ${answeredAfter} ms`);

  // A quick one: still answered at the second, not before.
  karotz = createFakeKarotz({ sleeping: true });
  ({ gladys } = await createTestApp({ karotz, options: { answerAfterMs: 100 } }));
  started = Date.now();
  ack = await gladys.fake.widgetAction(
    'karotz',
    'wake',
    {},
    { settings: { rabbit: RABBIT }, values: {} },
  );
  answeredAfter = Date.now() - started;
  assert.match(JSON.stringify(ack.data), /Le lapin se réveille/);
  assert.ok(answeredAfter >= 90, `answered after ${answeredAfter} ms`);

  // A refusal does not wait for the second: it is the toast, at once.
  karotz = createFakeKarotz({ sleeping: true });
  ({ gladys } = await createTestApp({ karotz, options: { answerAfterMs: 5000 } }));
  karotz.online = false;
  started = Date.now();
  ack = await gladys.fake.widgetAction(
    'karotz',
    'wake',
    {},
    { settings: { rabbit: RABBIT }, values: {} },
  );
  assert.ok(Date.now() - started < 4000, 'a failure answers before the second');
  assert.doesNotMatch(JSON.stringify(ack), /Le lapin se réveille/);
});

test('falling asleep from the widget: "Good night", then Wake up', async () => {
  const karotz = createFakeKarotz({ delays: { sleep: 200 } });
  const { gladys } = await createTestApp({
    karotz,
    options: { answerAfterMs: 20 },
  });
  const ack = await gladys.fake.widgetAction(
    'karotz',
    'sleep',
    {},
    { settings: { rabbit: RABBIT }, values: {} },
  );
  assert.match(JSON.stringify(ack.data), /Bonne nuit, lapin/);
  assert.deepEqual(buttonsOf(await cardOf(gladys)), ['sleep', 'mood', 'time', 'ears_random']);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(buttonsOf(await cardOf(gladys)), ['wake']);
});

test('the LED pulse switch keeps the mode while the LED is off', async () => {
  const karotz = createFakeKarotz({ ledColor: '21FF37', ledPulse: '1' });
  const { gladys } = await createTestApp({ karotz });
  const set = (key, value) =>
    gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:${key}` }, value);

  await set('led', 0);
  assert.equal(stateOf(gladys, 'led'), 0);
  assert.equal(stateOf(gladys, 'led-pulse'), 1, 'the switch does not drop to off with the LED');

  // Changed while off: remembered, and the LED stays off.
  const leds = karotz.callsTo('leds').length;
  await set('led-pulse', 0);
  await set('led-pulse', 1);
  assert.equal(karotz.callsTo('leds').length, leds);
  assert.equal(karotz.ledColor, '000000');
  assert.equal(stateOf(gladys, 'led-pulse'), 1);
  await set('led-pulse', 0);
  await set('led', 1);
  assert.deepEqual([karotz.ledColor, karotz.ledPulse], ['21FF37', '0']);
});

test('pulse on right after "LED off" does not light the LED again', async () => {
  const karotz = createFakeKarotz({ ledColor: '21FF37', ledPulse: '0', delays: { leds: 50 } });
  const { gladys } = await createTestApp({ karotz });
  const set = (key, value) =>
    gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:${key}` }, value);
  // Both sent at once, as two quick taps on the dashboard.
  await Promise.all([set('led', 0), set('led-pulse', 1)]);
  assert.equal(karotz.ledColor, '000000');
  assert.equal(stateOf(gladys, 'led-pulse'), 1);
  await set('led', 1);
  assert.deepEqual([karotz.ledColor, karotz.ledPulse], ['21FF37', '1']);
});

test('ears never placed are recalibrated once, on the first read', async () => {
  const { gladys, karotz } = await createTestApp();
  assert.equal(karotz.callsTo('ears_reset').length, 1);
  assert.equal(stateOf(gladys, 'ear-left'), 0);
  assert.equal(stateOf(gladys, 'ear-right'), 0);
});

test('both ears to 0 is the rest position: a recalibration, not a move', async () => {
  const waits = [];
  const { gladys, karotz } = await createTestApp({
    options: { sleepMs: async (ms) => waits.push(ms) },
  });
  const set = (key, value) =>
    gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:${key}` }, value);
  await set('ear-left', 6);
  const resets = karotz.callsTo('ears_reset').length;
  const moves = karotz.callsTo('ears').length;
  await set('ear-left', 0);
  assert.equal(karotz.callsTo('ears_reset').length, resets + 1);
  assert.equal(karotz.callsTo('ears').length, moves, 'no move to 0, 0');

  // The next move waits for the end of that recalibration.
  waits.length = 0;
  await set('ear-right', 4);
  assert.ok(
    waits.some((ms) => ms > 6000 && ms <= 8000),
    `waited ${waits}`,
  );
  assert.deepEqual(karotz.callsTo('ears').at(-1).params, { left: '0', right: '4', noreset: '1' });
});

test('the ears go back where they were after waking up, a mood or the clock', async () => {
  const { gladys, ctx, karotz } = await createTestApp();
  const set = (key, value) =>
    gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:${key}` }, value);
  const lastEars = () => karotz.callsTo('ears').at(-1)?.params;
  const settled = () => ctx.rabbits[0].commandQueue;
  const placed = { left: '5', right: '9', noreset: '1' };

  await set('ear-left', 5);
  await set('ear-right', 9);
  await set('awake', 0);
  const before = karotz.callsTo('ears').length;
  await set('awake', 1);
  await settled();
  assert.equal(karotz.callsTo('ears').length, before + 1);
  assert.deepEqual(lastEars(), placed);

  // Woken by its own schedule or button: the reading loop puts them back.
  karotz.sleeping = true;
  await ctx.readAll({ events: true });
  karotz.sleeping = false;
  await ctx.readAll({ events: true });
  await settled();
  assert.equal(karotz.callsTo('ears').length, before + 2);
  assert.deepEqual(lastEars(), placed);

  // A mood and the clock recalibrate the ears too.
  await gladys.fake.widgetAction(
    'karotz',
    'mood',
    {},
    { settings: { rabbit: RABBIT }, values: {} },
  );
  await settled();
  await gladys.fake.widgetAction(
    'karotz',
    'time',
    {},
    { settings: { rabbit: RABBIT }, values: {} },
  );
  await settled();
  assert.equal(karotz.callsTo('ears').length, before + 4);
  assert.deepEqual(lastEars(), placed);

  // Ears at 0 are where a recalibration leaves them: nothing to send.
  await set('ears-reset', 1);
  const afterReset = karotz.callsTo('ears').length;
  await set('awake', 0);
  await set('awake', 1);
  await settled();
  assert.equal(karotz.callsTo('ears').length, afterReset);
});

test('the rabbit is told the hour of Gladys, not its own UTC clock', async () => {
  const options = { now: () => new Date(2026, 10, 22, 13, 9) };
  const open = await createTestApp({ options });
  await open.gladys.fake.widgetAction(
    'karotz',
    'time',
    {},
    { settings: { rabbit: RABBIT }, values: {} },
  );
  await open.gladys.fake.sceneAction('say_time', { rabbit: RABBIT });
  assert.deepEqual(
    open.karotz.callsTo('apps/clock').map((call) => call.params.hour),
    ['13', '13'],
  );
  // LapinLibre says the time now when it gets no hour.
  const lapin = await createTestApp({
    karotz: createFakeKarotz({ system: 'lapinlibre' }),
    options,
  });
  await lapin.gladys.fake.sceneAction('say_time', { rabbit: RABBIT });
  assert.equal(lapin.karotz.callsTo('apps/clock')[0].params.hour, undefined);
});

test('the storage gauge shows its percentage with its unit', async () => {
  const { gladys } = await createTestApp();
  const gauge = (await cardOf(gladys)).components.find((c) => c.type === 'gauge');
  assert.deepEqual(
    { value: gauge.value, unit: gauge.unit, min: gauge.min, max: gauge.max },
    { value: 36, unit: '%', min: 0, max: 100 },
  );
});

test('a command refused by a sleeping rabbit fails the acknowledgement', async () => {
  const { gladys } = await createTestApp({ karotz: createFakeKarotz({ sleeping: true }) });
  const ack = await gladys.fake.setValue(
    { external_id: RABBIT },
    { external_id: `${RABBIT}:led-color` },
    255,
  );
  assert.equal(ack.success, false);
});

async function eventually(check, what) {
  for (let i = 0; i < 100; i += 1) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`never happened: ${what}`);
}

test('the Awake switch is answered before Gladys gives up, however long the rabbit takes', async () => {
  // Gladys gives up after 5 s and a real wake-up takes 12: 4 s are 50 ms here.
  const karotz = createFakeKarotz({ sleeping: true, delays: { wakeup: 300 } });
  const { gladys, ctx } = await createTestApp({ karotz, options: { setValueAnswerMs: 50 } });
  let started = Date.now();
  let ack = await gladys.fake.setValue(
    { external_id: RABBIT },
    { external_id: `${RABBIT}:awake` },
    1,
  );
  const answeredAfter = Date.now() - started;
  assert.equal(ack.success, true);
  assert.ok(answeredAfter >= 40 && answeredAfter < 250, `answered after ${answeredAfter} ms`);
  assert.equal(karotz.sleeping, true, 'still waking up when Gladys gets its answer');

  await ctx.rabbits[0].transitionDone;
  assert.equal(karotz.sleeping, false);
  assert.equal(stateOf(gladys, 'awake'), 1);

  // A quick command is answered as soon as it is done, not at the deadline.
  ctx.setValueAnswerMs = 5000;
  started = Date.now();
  ack = await gladys.fake.setValue(
    { external_id: RABBIT },
    { external_id: `${RABBIT}:led-color` },
    0xff0000,
  );
  assert.equal(ack.success, true);
  assert.ok(Date.now() - started < 1000, 'not held until the deadline');
});

test("Gladys' assistant turning every switch of a sleeping rabbit on at once", async () => {
  // Its "turn on the Karotz" sets Awake, LED and LED pulse to 1 together.
  const karotz = createFakeKarotz({ sleeping: true, delays: { wakeup: 200 } });
  const { gladys, ctx } = await createTestApp({ karotz, options: { setValueAnswerMs: 50 } });
  const on = (key) =>
    gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:${key}` }, 1);
  const started = Date.now();
  const acks = await Promise.all(['awake', 'led', 'led-pulse'].map(on));
  assert.ok(Date.now() - started < 180, 'every answer before the end of the wake-up');
  assert.deepEqual(
    acks.map((ack) => ack.success),
    [true, true, true],
  );

  await ctx.rabbits[0].commandQueue;
  const paths = karotz.calls.map((call) => call.path);
  assert.ok(paths.lastIndexOf('wakeup') < paths.indexOf('leds'), 'the LED waits for the wake-up');
  assert.equal(karotz.sleeping, false);
  assert.equal(karotz.ledPulse, '1');
});

test('a command that fails after its answer has the rabbit read again', async () => {
  // Falling asleep, and a LED color queued behind it: the sleeping rabbit
  // refuses the color after Gladys was told it was under way.
  const karotz = createFakeKarotz({ delays: { sleep: 150 } });
  const { gladys } = await createTestApp({ karotz, options: { setValueAnswerMs: 30 } });
  const reads = karotz.callsTo('status').length;
  const set = (key, value) =>
    gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:${key}` }, value);
  const acks = await Promise.all([set('awake', 0), set('led-color', 0xff0000)]);
  assert.deepEqual(
    acks.map((ack) => ack.success),
    [true, true],
  );
  // One read after falling asleep, one after the refused color.
  await eventually(() => karotz.callsTo('status').length >= reads + 2, 'the rabbit read again');
  assert.equal(karotz.ledColor, '00FF00');
  assert.equal(stateOf(gladys, 'awake'), 0);
});

test('speech and sounds wait for a wake-up in progress', async () => {
  const karotz = createFakeKarotz({ sleeping: true, delays: { wakeup: 150 } });
  const { gladys } = await createTestApp({ karotz, options: { setValueAnswerMs: 30 } });
  // A scene: wake the rabbit up (answered while it is at it), then speak and
  // play a sound. Sent at once, both would meet a rabbit still asleep.
  await gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:awake` }, 1);
  assert.equal(karotz.sleeping, true);
  const [spoken, played] = await Promise.all([
    gladys.fake.sceneAction('speak', { rabbit: RABBIT, text: 'Bonjour' }),
    gladys.fake.sceneAction('play_sound', { rabbit: RABBIT, sound: 'bip1' }),
  ]);
  assert.equal(spoken.success, true, 'spoken once awake, not refused');
  assert.equal(played.success, true, 'played once awake, not refused');
  assert.deepEqual(karotz.heard, ['bip1']);
});

test('the reading loop fires one scene event per transition', async () => {
  const { gladys, ctx, karotz } = await createTestApp();
  await ctx.readAll({ events: true });
  assert.deepEqual(gladys.fake.sceneEvents, [], 'nothing changed, nothing fired');

  karotz.sleeping = true;
  karotz.tags.push({ id: '0123ABCD', name: 'Keys', color_name: 'RED' });
  await ctx.readAll({ events: true });
  await ctx.readAll({ events: true });
  karotz.online = false;
  await ctx.readAll({ events: true });
  await ctx.readAll({ events: true });
  karotz.online = true;
  await ctx.readAll({ events: true });

  assert.deepEqual(
    gladys.fake.sceneEvents.map((e) => [e.key, e.data]),
    [
      ['sleep_changed', { device: RABBIT, state: 'asleep' }],
      [
        'rfid_tag_added',
        { device: RABBIT, tag_id: '0123ABCD', tag_name: 'Keys', tag_color: 'RED' },
      ],
      ['rabbit_offline', { device: RABBIT, host: HOST }],
      ['rabbit_online', { device: RABBIT, host: HOST }],
    ],
  );
});

test('a change made by the integration itself fires no scene event', async () => {
  const { gladys, ctx } = await createTestApp();
  await gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:awake` }, 0);
  await ctx.readAll({ events: true });
  assert.deepEqual(gladys.fake.sceneEvents, []);
});

test('scene actions drive the rabbit and return their outputs', async () => {
  const { gladys, karotz } = await createTestApp({ config: { tts_voice: '2' } });

  let ack = await gladys.fake.sceneAction('speak', { rabbit: RABBIT, text: 'Bonjour' });
  assert.equal(ack.success, true);
  assert.deepEqual(karotz.callsTo('tts')[0].params, { text: 'Bonjour', voice: '2', nocache: '0' });

  await gladys.fake.sceneAction('play_sound', { rabbit: RABBIT, sound: 'bip1' });
  await gladys.fake.sceneAction('play_sound', { rabbit: RABBIT, sound: 'http://radio.test/a.mp3' });
  assert.deepEqual(
    karotz.callsTo('sound').map((c) => c.params),
    [{ id: 'bip1' }, { url: 'http://radio.test/a.mp3' }],
  );

  ack = await gladys.fake.sceneAction('play_mood', { rabbit: RABBIT, mood: 12 });
  assert.deepEqual(ack.data.outputs, { mood: '12' });

  await gladys.fake.sceneAction('set_led', {
    rabbit: RABBIT,
    color: '#0000ff',
    pulse: true,
    speed: 500,
    color2: 'FF0000',
  });
  assert.deepEqual(karotz.callsTo('leds').at(-1).params, {
    color: '0000FF',
    pulse: '1',
    speed: '500',
    color2: 'FF0000',
  });

  await gladys.fake.sceneAction('move_ears', { rabbit: RABBIT, mode: 'random', left: 0, right: 0 });
  assert.equal(karotz.callsTo('ears_random').length, 1);

  ack = await gladys.fake.sceneAction('take_snapshot', { rabbit: RABBIT, silent: true });
  assert.deepEqual(ack.data.outputs, { filename: snapshotName(1) });
  assert.equal(gladys.fake.cameraImages.length, 1);
  // On the rabbit itself: its camera is one of its features.
  assert.equal(gladys.fake.cameraImages[0].device_external_id, RABBIT);

  for (const key of ['stop_sound', 'say_time']) {
    assert.equal((await gladys.fake.sceneAction(key, { rabbit: RABBIT })).success, true, key);
  }
});

test('the camera of the rabbit answers a fresh picture', async () => {
  const { gladys } = await createTestApp();
  const ack = await gladys.fake.getImage({ external_id: RABBIT });
  assert.equal(ack.success, true);
  assert.match(JSON.stringify(ack.data), /image\/jpg;base64,\/9j/);
});

test('widgets render exactly as sent, awake, asleep and offline', async () => {
  const { gladys, ctx, karotz } = await createTestApp();
  const get = async (key) => {
    const ack = await gladys.fake.widgetGet(key, { settings: { rabbit: RABBIT }, language: 'fr' });
    assert.equal(ack.success, true);
    assert.deepEqual(validateWidgetContent(ack.data.content), [], key);
    return ack.data.content;
  };

  const awake = await get('karotz');
  assert.equal(awake.components.filter((c) => c.type === 'button').length, 4);

  karotz.sleeping = true;
  await ctx.readAll();
  const asleep = await get('karotz');
  assert.deepEqual(
    asleep.components.filter((c) => c.type === 'button').map((c) => c.action.key),
    ['wake'],
  );

  karotz.online = false;
  await ctx.readAll();
  const offline = await get('karotz');
  assert.equal(offline.components.filter((c) => c.type === 'button').length, 0);
  await get('karotz_camera');
});

test('widget actions answer a toast, also when the rabbit refuses', async () => {
  const { gladys } = await createTestApp();
  const act = (widget, key, values) =>
    gladys.fake.widgetAction(widget, key, {}, { settings: { rabbit: RABBIT }, values });

  let ack = await act('karotz_camera', 'snapshot');
  assert.equal(ack.success, true);
  const content = (
    await gladys.fake.widgetGet('karotz_camera', { settings: { rabbit: RABBIT }, language: 'en' })
  ).data.content;
  assert.deepEqual(validateWidgetContent(content), []);
  const image = content.components.find((c) => c.type === 'image');
  assert.equal((await gladys.fake.widgetGetImage(image.key)).success, true);

  // The rabbit answers by moving or with a sound: no "Done" on top of it.
  for (const key of ['ears_random', 'mood', 'time']) {
    ack = await act('karotz', key);
    assert.equal(ack.success, true);
    assert.doesNotMatch(JSON.stringify(ack.data ?? {}), /fait|Done/);
  }

  await act('karotz', 'sleep');
  ack = await act('karotz', 'mood');
  assert.equal(ack.success, true, 'a sleeping rabbit is a message, not a failure');
});

test('the photos widget walks through the pictures stored on the rabbit', async () => {
  const karotz = createFakeKarotz({ photos: [1, 2, 3].map(snapshotName), snapshots: 3 });
  const { gladys } = await createTestApp({ karotz });
  const get = async () =>
    (await gladys.fake.widgetGet('karotz_camera', { settings: { rabbit: RABBIT }, language: 'fr' }))
      .data.content;
  const act = (key) =>
    gladys.fake.widgetAction(
      'karotz_camera',
      key,
      {},
      { settings: { rabbit: RABBIT }, values: {} },
    );
  const buttons = (content) =>
    content.components.filter((c) => c.type === 'button').map((c) => c.action.key);
  const caption = (content) => content.components.find((c) => c.variant === 'caption').text;

  // The newest first, the whole picture.
  let content = await get();
  assert.deepEqual(validateWidgetContent(content), []);
  assert.match(caption(content), /^3\/3 · 21\/11\/2026\s17:00:03$/u);
  assert.equal(content.components.find((c) => c.type === 'image').fit, 'contain');
  assert.deepEqual(buttons(content), ['snapshot', 'photo_previous', 'clear_snapshots']);

  // Back one: no toast, the card changes.
  const ack = await act('photo_previous');
  assert.equal(ack.success, true);
  assert.equal(ack.data?.message ?? null, null);
  content = await get();
  assert.match(caption(content), /^2\/3 /);
  assert.deepEqual(buttons(content), [
    'snapshot',
    'photo_previous',
    'photo_next',
    'clear_snapshots',
  ]);

  // The image key names that picture; it is fetched once from the rabbit.
  const key = content.components.find((c) => c.type === 'image').key;
  assert.equal(key, `photo-${MAC}-20261121170002`);
  assert.equal((await gladys.fake.widgetGetImage(key)).success, true);
  assert.equal((await gladys.fake.widgetGetImage(key)).success, true);
  assert.deepEqual(
    karotz.callsTo('snapshot_get').map((c) => c.params.filename),
    [snapshotName(2)],
  );
  // A key it never declared reaches no rabbit.
  assert.equal((await gladys.fake.widgetGetImage(`photo-${MAC}-20991231235959`)).success, false);

  // A new picture is shown at once, without asking the rabbit for it again.
  await act('snapshot');
  content = await get();
  assert.match(caption(content), /^4\/4 /);
  await gladys.fake.widgetGetImage(content.components.find((c) => c.type === 'image').key);
  assert.equal(karotz.callsTo('snapshot_get').length, 2, 'only the one snapshot fetches');

  await act('clear_snapshots');
  content = await get();
  assert.deepEqual(buttons(content), ['snapshot']);
});

test('a radio right after a voice clip of Gladys does start (OpenKarotz player handover)', async () => {
  // The real Karotz: the clip's player quits slower than the one second the
  // `sound` script gives it, and the radio never starts.
  const karotz = createFakeKarotz({ slowPlayer: true });
  const { gladys } = await createTestApp({ karotz });
  const clip = 'http://192.168.1.10:80/api/v1/tts/audio/0123abcd.wav';
  const radio = 'http://icecast.radiofrance.fr/fip-midfi.mp3';

  await gladys.fake.setValue(
    { external_id: RABBIT },
    { external_id: `${RABBIT}:play-notification` },
    clip,
  );
  const ack = await gladys.fake.sceneAction('play_sound', { rabbit: RABBIT, sound: radio });
  assert.equal(ack.success, true);
  assert.deepEqual(karotz.heard, [clip, radio]);
  assert.equal(karotz.player, radio);
  // The clip was asked to quit before the radio was sent.
  const order = karotz.calls.map((c) => `${c.path}${c.params.cmd ? `:${c.params.cmd}` : ''}`);
  const quit = order.lastIndexOf('sound_control:quit');
  assert.ok(quit !== -1 && quit < order.lastIndexOf('sound'));

  // "Stop the radio" stops it, and succeeds again with nothing playing.
  for (let i = 0; i < 2; i += 1) {
    const stop = await gladys.fake.sceneAction('stop_sound', { rabbit: RABBIT });
    assert.equal(stop.success, true);
  }
  assert.equal(karotz.player, null);
});

test('an https:// sound is refused on OpenKarotz, played on LapinLibre', async () => {
  const https = 'https://icecast.radiofrance.fr/fip-midfi.mp3';
  const openKarotz = await createTestApp();
  const refused = await openKarotz.gladys.fake.sceneAction('play_sound', { sound: https });
  assert.equal(refused.success, false);
  assert.equal(openKarotz.karotz.callsTo('sound').length, 0, 'nothing reaches the rabbit');
  await openKarotz.gladys.fake.sceneAction('play_sound', { sound: https.replace('https', 'http') });
  assert.equal(
    openKarotz.karotz.callsTo('sound').at(-1).params.url,
    https.replace('https', 'http'),
  );

  const lapinLibre = await createTestApp({ karotz: createFakeKarotz({ system: 'lapinlibre' }) });
  const played = await lapinLibre.gladys.fake.sceneAction('play_sound', { sound: https });
  assert.equal(played.success, true);
  assert.equal(lapinLibre.karotz.callsTo('sound').at(-1).params.url, https);
});

test('Gladys can speak through the rabbit with its own voice', async () => {
  const notify = (app, url) =>
    app.gladys.fake.setValue(
      { external_id: RABBIT },
      { external_id: `${RABBIT}:play-notification` },
      url,
    );
  const local = 'http://192.168.1.10:80/api/v1/tts/audio/3f9a2c.mp3';
  const gladysPlus = 'https://api.gladysgateway.com/tts/ac365e90/generate.mp3';

  const openKarotz = await createTestApp();
  const feature = openKarotz.gladys.fake.discoveredDevices[0].features.find((f) =>
    f.external_id.endsWith(':play-notification'),
  );
  assert.deepEqual([feature.category, feature.type], ['music', 'play_notification']);

  // A voice integration: Gladys serves the clip in http on the LAN.
  assert.equal((await notify(openKarotz, local)).success, true);
  assert.equal(openKarotz.karotz.callsTo('sound').at(-1).params.url, local);
  // Gladys Plus: https, which OpenKarotz cannot play.
  assert.equal((await notify(openKarotz, gladysPlus)).success, false);
  assert.equal((await notify(openKarotz, 'not a url')).success, false);
  assert.equal(openKarotz.karotz.callsTo('sound').length, 1);

  const lapinLibre = await createTestApp({ karotz: createFakeKarotz({ system: 'lapinlibre' }) });
  assert.equal((await notify(lapinLibre, gladysPlus)).success, true);
  assert.equal(lapinLibre.karotz.callsTo('sound').at(-1).params.url, gladysPlus);
});

test('the ears have push buttons: at random, and back to 0', async () => {
  const { gladys, karotz } = await createTestApp();
  const keys = gladys.fake.discoveredDevices[0].features.map((f) => f.external_id.split(':').pop());
  assert.ok(keys.includes('ears-random') && keys.includes('ears-reset'));
  const push = (key) =>
    gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:${key}` }, 1);

  await push('ears-random');
  assert.equal(karotz.callsTo('ears_random').length, 1);
  // OpenKarotz's ears_random names the ears the other way round from `ears`
  // (left 3, right 11 in the answer): the sliders follow `ears`.
  assert.equal(stateOf(gladys, 'ear-left'), 11);
  assert.equal(stateOf(gladys, 'ear-right'), 3);
  const resets = karotz.callsTo('ears_reset').length;
  await push('ears-reset');
  assert.equal(karotz.callsTo('ears_reset').length, resets + 1);
  assert.equal(stateOf(gladys, 'ear-left'), 0);
  assert.equal(stateOf(gladys, 'ear-right'), 0);
});

test('LapinLibre names the ears of a random move as its sliders do', async () => {
  const { gladys } = await createTestApp({ karotz: createFakeKarotz({ system: 'lapinlibre' }) });
  await gladys.fake.setValue({ external_id: RABBIT }, { external_id: `${RABBIT}:ears-random` }, 1);
  assert.equal(stateOf(gladys, 'ear-left'), 3);
  assert.equal(stateOf(gladys, 'ear-right'), 11);
});

test('the version comes from get_version, with the version of the system', async () => {
  const { gladys } = await createTestApp();
  const [device] = gladys.fake.discoveredDevices;
  assert.equal(
    device.params.find((p) => p.name === 'FIRMWARE_VERSION').value,
    'OpenKarotz 2.0.5 (2.0.r8)',
  );
});

test('the network search shows the real version, not the frozen one of the status', async () => {
  // Free Rabbits OS: its status says 200, its get_version says 210.
  const { gladys } = await createTestApp({
    karotz: createFakeKarotz({ frozenStatusVersion: '200' }),
  });
  const ack = await gladys.fake.action('find_rabbits', { subnet: '192.168.1' });
  assert.equal(ack.success, true);
  assert.match(JSON.stringify(ack.data), /192\.168\.1\.70 \(OpenKarotz 2\.0\.5 \(2\.0\.r8\)\)/);
  assert.doesNotMatch(JSON.stringify(ack.data), /OpenKarotz 200/);
});

test('a LapinLibre or Terrier OS rabbit behind its web password is driven the same way', async () => {
  const karotz = createFakeKarotz({ system: 'lapinlibre', password: 'carrot-2026' });
  const { gladys, ctx } = await createTestApp({
    karotz,
    config: { web_password: 'other-rabbit carrot-2026' },
  });
  const [device] = gladys.fake.discoveredDevices;
  // Same MAC, so the same device as under OpenKarotz.
  assert.equal(device.external_id, RABBIT);
  assert.deepEqual(
    device.params.find((p) => p.name === 'FIRMWARE_VERSION'),
    {
      name: 'FIRMWARE_VERSION',
      value: 'LapinLibre 4f2c1a0 (0.2.0)',
    },
  );
  assert.equal(gladys.fake.connectionStatus.connected, true);

  const ack = await gladys.fake.action('test_connection', {});
  assert.equal(ack.success, true);
  assert.match(JSON.stringify(ack.data), /LapinLibre 4f2c1a0 \(0\.2\.0\), awake/);

  // Its own refusals reach the user translated.
  karotz.speechServer = false;
  const spoken = await gladys.fake.sceneAction('speak', { text: 'Bonjour' });
  assert.equal(spoken.success, false);
  await assert.rejects(speak(ctx, ctx.rabbits[0], 'Bonjour'), (err) =>
    /serveur de synthèse vocale/.test(describeError(err).fr),
  );
});

test('a rabbit that refuses the web password is reported as such', async () => {
  const karotz = createFakeKarotz({ system: 'lapinlibre', password: 'carrot-2026' });
  const { gladys } = await createTestApp({ karotz, config: { web_password: 'wrong-pass' } });
  assert.deepEqual(gladys.fake.discoveredDevices, []);
  assert.equal(gladys.fake.connectionStatus.connected, false);
  assert.match(JSON.stringify(gladys.fake.connectionStatus), /web password/);

  const ack = await gladys.fake.action('test_connection', {});
  assert.equal(ack.success, false);
  assert.match(ack.error.fr, /mot de passe web refusé/);
  assert.doesNotMatch(JSON.stringify(ack.error), /wrong-pass|carrot-2026/);
});

test('configuration buttons succeed (green) when the operation worked', async () => {
  const { gladys, karotz } = await createTestApp();

  let ack = await gladys.fake.action('test_connection', {});
  assert.equal(ack.success, true);
  assert.match(JSON.stringify(ack.data), /OpenKarotz 2\.0\.5/);

  ack = await gladys.fake.action('find_rabbits', { subnet: '192.168.1' });
  assert.equal(ack.success, true);
  assert.match(JSON.stringify(ack.data), /192\.168\.1\.70 \(OpenKarotz 2\.0\.5 \(2\.0\.r8\)\)/);

  // Nothing typed: the network of the configured rabbit is searched.
  ack = await gladys.fake.action('find_rabbits', {});
  assert.equal(ack.success, true);
  assert.match(JSON.stringify(ack.data), /192\.168\.1\.70 \(OpenKarotz 2\.0\.5 \(2\.0\.r8\)\)/);

  ack = await gladys.fake.action('identify', { rabbit: RABBIT });
  assert.equal(ack.success, true);
  // Blue pulse, then back to the previous LED.
  const leds = karotz.callsTo('leds').map((c) => c.params.color);
  assert.deepEqual(leds, ['0000FF', '00FF00']);

  ack = await gladys.fake.action('reboot', { rabbit: RABBIT });
  assert.equal(ack.success, true);
  assert.equal(karotz.callsTo('reboot').length, 1);
});

test('configuration buttons fail (red) with a message in the language of the user', async () => {
  const { gladys, ctx, karotz } = await createTestApp();
  const failure = async (key, fields, pattern) => {
    const ack = await gladys.fake.action(key, fields);
    assert.equal(ack.success, false, `${key} must fail`);
    // The error is a multi-language object: Gladys shows the user's language.
    assert.deepEqual(Object.keys(ack.error).sort(), ['de', 'en', 'es', 'fr'], key);
    assert.match(`${ack.error.en} ${ack.error.fr}`, pattern, key);
  };

  // Public ranges are never scanned, and an empty network is a failure.
  await failure('find_rabbits', { subnet: '8.8.8' }, /192\.168\.1/);
  await failure('find_rabbits', { subnet: '10.9.9' }, /No rabbit answered/);

  // Nothing chosen in the list: the integration answers, in every language,
  // not the core with a raw "fields.rabbit: required".
  await failure('identify', {}, /Choisissez d'abord un lapin/);
  await failure('reboot', {}, /Choose a rabbit in the list first/);
  assert.equal(karotz.callsTo('reboot').length, 0, 'nothing rebooted without a choice');

  // A sleeping rabbit refuses the LED: identify fails.
  karotz.sleeping = true;
  await failure('identify', { rabbit: RABBIT }, /Le lapin dort/);
  karotz.sleeping = false;

  karotz.online = false;
  await failure('test_connection', {}, /pas de réponse/);
  await failure('reboot', { rabbit: RABBIT }, /The rabbit does not answer/);

  // A rabbit is known by the MAC of its first answer: before it, a clear
  // message instead of "Unknown rabbit: ext:...".
  ctx.rabbits[0].id = null;
  await failure('identify', { rabbit: RABBIT }, /pas encore répondu depuis le démarrage/);
  await failure('reboot', { rabbit: RABBIT }, /not answered since the integration started/);
  const toast = await gladys.fake.widgetAction(
    'karotz',
    'wake',
    {},
    { settings: { rabbit: RABBIT }, values: {} },
  );
  assert.match(JSON.stringify(toast.data), /pas encore répondu/);

  // A rabbit no longer in the configuration.
  ctx.rabbits = [];
  await failure('identify', { rabbit: RABBIT }, /n'est plus dans « Adresses des lapins »/);

  await failure('test_connection', {}, /Enter the address/);
});

test('a widget without a rabbit chosen asks for one instead of taking the first', async () => {
  const { gladys, karotz } = await createTestApp();
  for (const key of ['karotz', 'karotz_camera']) {
    for (const settings of [{}, { rabbit: '' }]) {
      const ack = await gladys.fake.widgetGet(key, { settings, language: 'fr' });
      assert.equal(ack.success, true, key);
      const texts = ack.data.content.components.map((c) => c.text?.fr ?? c.text);
      assert.deepEqual(texts, ['Choisissez un lapin dans les réglages de ce widget.'], key);
    }
  }
  const before = karotz.calls.length;
  const toast = await gladys.fake.widgetAction('karotz', 'wake', {}, { settings: {}, values: {} });
  assert.equal(toast.success, true);
  assert.match(JSON.stringify(toast.data), /Choose a rabbit in the settings/);
  assert.equal(karotz.calls.length, before, 'nothing sent to a rabbit');
});
