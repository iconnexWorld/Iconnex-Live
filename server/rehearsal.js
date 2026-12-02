import { setTimeout as sleep } from 'node:timers/promises';
import { sceneById } from './scenes.js';

const steps = [
  ['record', 'เริ่มอัดวิดีโอ'],
  ['waiting', 'หน้ารอและนับถอยหลัง'],
  ['take', 'Preview → TAKE'],
  ['mic', 'ตรวจสัญญาณไมค์'],
  ['safe', 'Safe และคืนเสียงไมค์'],
  ['ending', 'ฉากจบ'],
  ['restore', 'หยุดอัดและคืนค่า OBS']
];

export function startAutoRehearsal(live) {
  const { state } = live;
  if (live.autoRehearsal) throw new Error('กำลังซ้อมอัตโนมัติอยู่');
  if (!state.rehearsal || !state.installed || !live.obs.status.connected || !state.waitingInstalled) {
    throw new Error('เข้าโหมดซ้อมและติดตั้งฉากรอเริ่มรายการก่อนทดสอบ');
  }
  if (state.stream.active || state.record.active || state.install?.running || state.safe.active
    || live.outputChange || live.safeChange || live.programChange || live.booth?.busy || live.booth?.current
    || live.replay?.busy || live.replay?.playing) {
    throw new Error('หยุดอัด ออกจาก Safe และรอให้ OBS ทำงานปัจจุบันเสร็จก่อนทดสอบ');
  }

  const run = { session: state.rehearsal, connection: live.obs.config, cancelled: false, cleaning: false };
  live.autoRehearsal = run;
  live.set({ rehearsalRun: { status: 'running', steps: steps.map(([id, label]) => ({ id, label, status: 'queued' })) } });
  run.done = execute(live, run);
}

async function execute(live, run) {
  const { obs, state } = live;
  const call = (type, data) => obs.call(type, data);
  const action = (type, payload) => live.action({ type, ...payload }, run);
  const report = (patch) => live.set({ rehearsalRun: { ...state.rehearsalRun, ...patch } });
  const step = (id, status, note) => report({
    steps: state.rehearsalRun.steps.map((item) => item.id === id ? { ...item, status, note } : item)
  });
  const attached = () => state.rehearsal === run.session && obs.status.connected && obs.config === run.connection
    && state.installed && !live.collectionChanging && !state.install?.running && !live.streamStarting;
  run.guard = () => {
    if (!attached()) throw new Error('OBS หรือสถานะออกอากาศเปลี่ยน · หยุดส่งคำสั่งไปที่ OBS');
    if (run.cancelled && !run.cleaning) throw new Error('หยุดทดสอบตามคำสั่ง');
  };
  const offline = async () => {
    run.guard();
    const { outputActive } = await call('GetStreamStatus');
    if (outputActive && obs.config === run.connection) live.set({ stream: { ...state.stream, active: true } });
    run.guard();
  };
  const pause = async (ms) => {
    await sleep(ms);
    run.guard();
  };
  const verify = async (read, expected, message) => {
    const deadline = Date.now() + 8000;
    while (true) {
      run.guard();
      if (await read() === expected) return;
      if (Date.now() >= deadline) throw new Error(message);
      await pause(100);
    }
  };
  const program = async () => (await call('GetCurrentProgramScene')).currentProgramSceneName;
  const preview = async () => (await call('GetCurrentPreviewScene')).currentPreviewSceneName;
  const studio = async () => (await call('GetStudioModeEnabled')).studioModeEnabled;
  const recording = async () => (await call('GetRecordStatus')).outputActive;
  const setStudio = async (on) => {
    if (await studio() !== on) {
      await offline();
      await action('studio', { on });
      await verify(studio, on, 'OBS ยังไม่ยืนยัน Studio Mode');
    }
    live.set(on ? { studio: true } : { studio: false, preview: null, previewName: null });
  };
  const verifyProgram = (id) => verify(program, sceneById(id).obs, 'OBS ยังไม่ยืนยันฉากบน Program');

  let original;
  let testCountdown;
  let ownsRecording = false;
  let file;
  let current = 'record';
  let status = 'passed';
  let error;
  try {
    step(current, 'running');
    await offline();
    if ((await recording()) || live.recordStarting) throw new Error('OBS กำลังอัดวิดีโออยู่');
    const beforeStudio = await studio();
    original = { program: await program(), studio: beforeStudio, preview: beforeStudio ? await preview() : null, countdown: state.countdown };
    await offline();
    await action('record', { on: true });
    ownsRecording = true;
    await verify(recording, true, 'OBS ยังไม่เริ่มอัดวิดีโอ');
    step(current, 'passed');

    step(current = 'waiting', 'running');
    await setStudio(false);
    await offline();
    await action('scene', { id: 'waiting' });
    await verifyProgram('waiting');
    testCountdown = { endsAt: Date.now() + 3000 };
    live.set({ countdown: testCountdown });
    await pause(3100);
    live.set({ countdown: original.countdown });
    step(current, 'passed');

    step(current = 'take', 'running');
    await setStudio(true);
    await offline();
    await action('scene', { id: 'main' });
    const next = sceneById('main').obs;
    await verify(preview, next, 'OBS ยังไม่ยืนยันฉากหลักบน Preview');
    await offline();
    await action('take', { preview: next });
    await verifyProgram('main');
    step(current, 'passed');

    step(current = 'mic', 'running', 'ลองพูดใส่ไมค์ตอนนี้');
    const microphones = state.audio.filter((channel) => channel.microphone || channel.name.startsWith('IX Mic '));
    const heard = new Set();
    let lastLevels = live.levels;
    for (let sample = 0; microphones.length && sample < 12; sample++) {
      await pause(250);
      if (live.levels === lastLevels) continue;
      lastLevels = live.levels;
      for (const mic of microphones) {
        if (!mic.muted && lastLevels[mic.name]?.some((level) => level > -59)) heard.add(mic.name);
      }
    }
    const name = (mic) => mic.alias || mic.label || mic.name;
    const muted = microphones.filter((mic) => mic.muted).map(name);
    const silent = microphones.filter((mic) => !mic.muted && !heard.has(mic.name)).map(name);
    if (!microphones.length) step(current, 'warn', 'OBS ไม่มีไมค์ให้ตรวจ');
    else if (muted.length || silent.length) {
      step(current, 'warn', [muted.length && `ปิดเสียงอยู่ · ${muted.join(', ')}`, silent.length && `ไม่พบสัญญาณ · ${silent.join(', ')}`].filter(Boolean).join(' · '));
    }
    else step(current, 'passed', 'พบสัญญาณจากมิเตอร์ OBS');

    step(current = 'safe', 'running');
    await offline();
    await action('safe', { on: true });
    await verifyProgram('brb');
    const { prevMutes, unmuted, unverified } = state.safe;
    if (!state.safe.active || unmuted?.length || unverified?.length) throw new Error('OBS ยืนยันการปิดไมค์ได้ไม่ครบ');
    await pause(1000);
    await offline();
    await action('safe', { on: false });
    await verifyProgram('main');
    for (const [inputName, wasMuted] of Object.entries(prevMutes)) {
      if ((await call('GetInputMute', { inputName })).inputMuted !== wasMuted) throw new Error(`OBS คืนเสียงไมค์ไม่ได้ · ${inputName}`);
    }
    step(current, 'passed');

    step(current = 'ending', 'running');
    await setStudio(false);
    await offline();
    await action('scene', { id: 'ending' });
    await verifyProgram('ending');
    await pause(1600);
    step(current, 'passed');
  } catch (failure) {
    error = failure.message;
    status = run.cancelled && attached() ? 'cancelled' : 'failed';
    step(current, status, error);
  }

  run.cleaning = true;
  if (testCountdown && state.countdown === testCountdown) live.set({ countdown: original.countdown });
  if (original) {
    step('restore', 'running');
    try {
      await offline();
      let recordingError;
      try {
        if (ownsRecording && await recording()) {
          await offline();
          file = await live.stopRehearsalRecording(attached);
        } else if (status === 'passed') {
          throw new Error('การอัดหยุดก่อนจบรอบทดสอบ');
        }
      } catch (failure) {
        recordingError = failure;
      }
      await offline();
      await live.safeChange?.catch(() => {});
      await live.changeProgram(async () => {
        await offline();
        if (await program() !== original.program) {
          run.guard();
          await call('SetCurrentProgramScene', { sceneName: original.program });
          await verify(program, original.program, 'OBS ยังไม่ยืนยันการคืนฉาก');
          live.set({ program: live.sceneId(original.program), programName: original.program });
        }
        run.guard();
        if (state.safe.active) await live.leaveSafeAudio();
      });
      await setStudio(original.studio);
      if (original.preview) {
        await offline();
        await call('SetCurrentPreviewScene', { sceneName: original.preview });
        await verify(preview, original.preview, 'OBS ยังไม่ยืนยันการคืน Preview');
      }
      if (recordingError) throw recordingError;
      step('restore', 'passed');
    } catch (failure) {
      status = 'failed';
      error = failure.message;
      step('restore', 'failed', error);
    }
  }
  live.autoRehearsal = null;
  report({ status, file, error });
}
