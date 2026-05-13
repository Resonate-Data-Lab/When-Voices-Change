/**
 * Record → play with distortion (tier ramps up each new “Start recording”).
 *
 * Recording (capture only):
 *   navigator.mediaDevices.getUserMedia(), MediaRecorder, Blob chunks
 *
 * Playback (Web Audio API — all processing here):
 *   AudioContext
 *   AudioBufferSourceNode + decodeAudioData(blob)  [preferred]
 *   OR MediaElementAudioSourceNode(<audio>)        [if decode fails]
 *   → Gain (input drive) → Gain (pre) → WaveShaperNode (one or two stages, tanh saturation)
 *   → BiquadFilterNode (highpass, tier-dependent) → Gain (makeup / master)
 *   (No compressor before distortion — it was keeping peaks too small to hear fuzz.)
 *   → AudioDestinationNode (default output: speakers / earbuds)
 *
 * WaveShaperNode curves + drive/pre gain + high-pass frequency scale with `recordingGeneration`.
 */

const recordBtn = document.getElementById("record");
const playAgainBtn = document.getElementById("playAgain");
const resetTierBtn = document.getElementById("resetTier");
const statusEl = document.getElementById("status");
const tierDisplayEl = document.getElementById("tierDisplay");

let stream = null;
let mediaRecorder = null;
let chunks = [];
let lastBlob = null;
let lastObjectUrl = null;

let audioContext = null;
/**
 * @type {{
 *   type: "buffers",
 *   sources: AudioBufferSourceNode[],
 *   cleanup?: (() => void)
 * } | {
 *   type: "media",
 *   audio: HTMLAudioElement,
 *   cleanup?: (() => void)
 * } | null}
 */
let activePlayback = null;

/** Increments every time a new recording is started (each full take). */
let recordingGeneration = 0;
let lastPlaybackGeneration = 0;

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle("error", isError);
}

function refreshTierHint() {
  if (!tierDisplayEl) return;
  const nextTier = recordingGeneration + 1;

  if (recordingGeneration === 0) {
    tierDisplayEl.innerHTML =
      '<strong>Tier 1</strong> is next — mildest distortion (preset I). ' +
      'Each time you finish a take and press <strong>Start recording</strong> again, ' +
      'the counter goes to tier 2, 3, then 4 (max), and the sound gets heavier.';
    return;
  }

  const clamped = Math.min(4, nextTier);
  tierDisplayEl.innerHTML =
    `Next recording → <strong>tier ${clamped}</strong> ` +
    `(step up from tier ${Math.min(4, recordingGeneration)}). Distortion increases each new take.`;
}

function getAudioContext() {
  if (!audioContext) {
    audioContext = new AudioContext();
  }
  return audioContext;
}

function stopActivePlayback() {
  if (!activePlayback) return;
  if (activePlayback.cleanup) {
    try {
      activePlayback.cleanup();
    } catch {
      /* ignore cleanup errors */
    }
  }
  if (activePlayback.type === "buffers") {
    for (const s of activePlayback.sources) {
      try {
        s.stop(0);
      } catch {
        /* already stopped */
      }
      try {
        s.disconnect();
      } catch {
        /* ignore */
      }
    }
  } else if (activePlayback.type === "media") {
    activePlayback.audio.pause();
    activePlayback.audio.src = "";
  }
  activePlayback = null;
}

/** Gentle saturation (tanh) — light warmth at low tiers, heavier only when amount is high. */
function makeDistortionCurve(amount01) {
  const n = 65536;
  const curve = new Float32Array(n);
  const a = Math.max(0, Math.min(1, amount01));
  const k = 0.06 + a * 5.5;

  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(k * x);
  }
  return curve;
}

/**
 * Lift quiet recordings slightly so soft distortion is still heard; avoids pushing hot signals harder.
 */
function normalizeDecodedBuffer(buffer) {
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i]);
      if (v > peak) peak = v;
    }
  }
  if (peak <= 1e-8) return;
  const target = 0.12;
  let g = target / peak;
  g = Math.min(3.2, Math.max(0.55, g));
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) data[i] *= g;
  }
}

function playbackProfileForGeneration(gen) {
  const g = Math.min(4, Math.max(1, gen));
  const tiers = [
    { label: "I", mode: "filters", hp: 380, lp: 2900, makeup: 1.08 },
    { label: "II", mode: "triangle", hp: 210, lfoRate: 6.8, lfoDepth: 0.93, lfoBias: 0.12, pulseShaping: 0.38, makeup: 1.08 },
    { label: "III", mode: "ring", ringFreq: 42, ringMix: 0.92, makeup: 0.98 },
    { label: "IV", mode: "wobble", hp: 260, wobbleRate: 6.2, wobbleDepth: 0.18, wobbleMix: 0.78, pre: 4.2, a1: 0.12, makeup: 0.9 },
  ];

  return { ...tiers[g - 1], tierIndex: g };
}

function connectTierEffectChain(ctx, input, profile) {
  const mode = profile.mode || "distortion";

  if (mode === "filters") {
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = profile.hp ?? 220;
    hp.Q.value = 0.71;

    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = profile.lp ?? 3200;
    lp.Q.value = 0.71;

    const makeup = ctx.createGain();
    makeup.gain.value = profile.makeup ?? 1;

    input.connect(hp);
    hp.connect(lp);
    lp.connect(makeup);
    return { output: makeup, cleanup: null };
  }

  if (mode === "triangle") {
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = profile.hp ?? 120;
    hp.Q.value = 0.71;

    const shape = ctx.createWaveShaper();
    shape.curve = makeDistortionCurve(profile.pulseShaping ?? 0.25);
    shape.oversample = "4x";

    const amp = ctx.createGain();
    const makeup = ctx.createGain();
    makeup.gain.value = profile.makeup ?? 1;

    const lfo = ctx.createOscillator();
    lfo.type = "triangle";
    lfo.frequency.value = profile.lfoRate ?? 4.2;
    const depth = Math.max(0, Math.min(1, profile.lfoDepth ?? 0.7));
    const bias = Math.max(-0.35, Math.min(0.35, profile.lfoBias ?? 0));
    const lfoDepth = ctx.createGain();
    lfoDepth.gain.value = depth / 2;
    amp.gain.value = 1 - depth / 2 + bias;

    input.connect(hp);
    hp.connect(shape);
    shape.connect(amp);
    amp.connect(makeup);
    lfo.connect(lfoDepth);
    lfoDepth.connect(amp.gain);
    lfo.start();

    return {
      output: makeup,
      cleanup: () => {
        try {
          lfo.stop();
        } catch {
          /* ignore */
        }
        lfo.disconnect();
      },
    };
  }

  if (mode === "ring") {
    const dry = ctx.createGain();
    const ring = ctx.createGain();
    const sum = ctx.createGain();
    const makeup = ctx.createGain();

    const mix = Math.max(0, Math.min(1, profile.ringMix ?? 0.85));
    dry.gain.value = 1 - mix;
    makeup.gain.value = profile.makeup ?? 0.95;

    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = profile.ringFreq ?? 30;
    osc.connect(ring.gain);

    input.connect(dry);
    input.connect(ring);
    dry.connect(sum);
    ring.connect(sum);
    sum.connect(makeup);
    osc.start();

    return {
      output: makeup,
      cleanup: () => {
        try {
          osc.stop();
        } catch {
          /* ignore */
        }
        osc.disconnect();
      },
    };
  }

  if (mode === "wobble") {
    const dry = ctx.createGain();
    const wet = ctx.createGain();
    const sum = ctx.createGain();

    const mix = Math.max(0, Math.min(1, profile.wobbleMix ?? 0.75));
    dry.gain.value = 1 - mix;
    wet.gain.value = mix;

    const srcA = ctx.createGain();
    const srcB = ctx.createGain();
    input.connect(srcA);
    input.connect(srcB);

    const delay = ctx.createDelay(0.06);
    const wobble = ctx.createOscillator();
    const wobbleDepth = ctx.createGain();
    wobble.type = "triangle";
    wobble.frequency.value = profile.wobbleRate ?? 6;
    wobbleDepth.gain.value = Math.max(0, Math.min(0.03, profile.wobbleDepth ?? 0.016));
    wobble.connect(wobbleDepth);
    wobbleDepth.connect(delay.delayTime);
    wobble.start();

    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = profile.hp ?? 240;
    hp.Q.value = 0.71;

    const drive = ctx.createGain();
    drive.gain.value = profile.pre ?? 3.5;
    const shaper = ctx.createWaveShaper();
    shaper.curve = makeDistortionCurve(profile.a1 ?? 0.1);
    shaper.oversample = "4x";

    const makeup = ctx.createGain();
    makeup.gain.value = profile.makeup ?? 0.9;

    srcA.connect(dry);
    dry.connect(sum);

    srcB.connect(delay);
    delay.connect(hp);
    hp.connect(drive);
    drive.connect(shaper);
    shaper.connect(wet);
    wet.connect(sum);
    sum.connect(makeup);

    return {
      output: makeup,
      cleanup: () => {
        try {
          wobble.stop();
        } catch {
          /* ignore */
        }
        wobble.disconnect();
      },
    };
  }

  const driveIn = ctx.createGain();
  driveIn.gain.value = profile.inputDrive ?? 0.82;

  const preGain = ctx.createGain();
  const ws1 = ctx.createWaveShaper();

  preGain.gain.value = profile.pre;
  ws1.curve = makeDistortionCurve(profile.a1);
  ws1.oversample = "4x";

  input.connect(driveIn);
  driveIn.connect(preGain);
  preGain.connect(ws1);

  let lastNode = ws1;

  if (profile.second) {
    const midGain = ctx.createGain();
    midGain.gain.value = profile.mid;
    const ws2 = ctx.createWaveShaper();
    ws2.curve = makeDistortionCurve(profile.a2);
    ws2.oversample = "4x";
    lastNode.connect(midGain);
    midGain.connect(ws2);
    lastNode = ws2;
  }

  if (profile.hp > 0) {
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = profile.hp;
    hp.Q.value = 0.71;
    lastNode.connect(hp);
    lastNode = hp;
  }

  const makeup = ctx.createGain();
  makeup.gain.value = profile.makeup;
  lastNode.connect(makeup);

  return { output: makeup, cleanup: null };
}

function pickRecorderMimeType() {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  for (const t of candidates) {
    if (MediaRecorder.isTypeSupported(t)) return t;
  }
  return "";
}

function stopMicTracks() {
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
}

function revokeLastUrl() {
  if (lastObjectUrl) {
    URL.revokeObjectURL(lastObjectUrl);
    lastObjectUrl = null;
  }
}

function playBlobPlain(blob) {
  revokeLastUrl();
  lastObjectUrl = URL.createObjectURL(blob);
  const audio = new Audio(lastObjectUrl);
  audio.addEventListener("ended", () => {
    setStatus("Playback finished (clean fallback).");
  });
  audio.addEventListener("error", () => {
    setStatus("Could not play this recording in your browser.", true);
  });
  return audio.play();
}

async function playBlobWithDistortion(blob, generation) {
  const ctx = getAudioContext();
  await ctx.resume();
  stopActivePlayback();

  const profile = playbackProfileForGeneration(generation);

  let buffer;
  try {
    const ab = await blob.arrayBuffer();
    buffer = await ctx.decodeAudioData(ab.slice(0));
  } catch (err) {
    console.warn(err);
    setStatus(
      "Could not decode to a buffer; using live playback through the same distortion chain.",
      false
    );
    await playThroughMediaElementWithDistortion(blob, generation);
    return;
  }

  normalizeDecodedBuffer(buffer);

  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.detune.value = (generation - 1) * 3;

  const { output, cleanup } = connectTierEffectChain(ctx, src, profile);
  const master = ctx.createGain();
  master.gain.value = 0.95;
  output.connect(master);
  master.connect(ctx.destination);

  activePlayback = { type: "buffers", sources: [src], cleanup: cleanup || undefined };

  src.addEventListener("ended", () => {
    if (
      activePlayback &&
      activePlayback.type === "buffers" &&
      activePlayback.sources.includes(src)
    ) {
      if (activePlayback.cleanup) {
        try {
          activePlayback.cleanup();
        } catch {
          /* ignore cleanup errors */
        }
      }
      activePlayback = null;
    }
    setStatus(`Finished — tier ${profile.tierIndex} (${profile.label}).`);
    refreshTierHint();
  });

  src.addEventListener("error", () => {
    setStatus("Playback error.", true);
  });

  src.start(0);
}

async function playThroughMediaElementWithDistortion(blob, generation) {
  const ctx = getAudioContext();
  await ctx.resume();
  stopActivePlayback();

  const profile = playbackProfileForGeneration(generation);

  revokeLastUrl();
  const url = URL.createObjectURL(blob);
  lastObjectUrl = url;

  const audio = new Audio(url);

  const mes = ctx.createMediaElementSource(audio);

  const { output, cleanup } = connectTierEffectChain(ctx, mes, profile);
  const master = ctx.createGain();
  master.gain.value = 0.95;
  output.connect(master);
  master.connect(ctx.destination);

  activePlayback = { type: "media", audio, cleanup: cleanup || undefined };

  audio.addEventListener("ended", () => {
    if (activePlayback && activePlayback.cleanup) {
      try {
        activePlayback.cleanup();
      } catch {
        /* ignore cleanup errors */
      }
    }
    activePlayback = null;
    revokeLastUrl();
    setStatus(`Finished — tier ${profile.tierIndex} (${profile.label}).`);
    refreshTierHint();
  });

  try {
    await audio.play();
  } catch (err) {
    console.error(err);
    activePlayback = null;
    setStatus("Playback blocked or failed; trying basic player.", true);
    playBlobPlain(blob);
  }
}

async function startRecording() {
  stopActivePlayback();
  playAgainBtn.hidden = true;
  stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  chunks = [];
  const mimeType = pickRecorderMimeType();
  mediaRecorder = mimeType
    ? new MediaRecorder(stream, { mimeType })
    : new MediaRecorder(stream);

  recordingGeneration = Math.min(4, recordingGeneration + 1);
  const genThisTake = recordingGeneration;

  mediaRecorder.addEventListener("dataavailable", (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  });

  mediaRecorder.addEventListener("stop", () => {
    stopMicTracks();
    mediaRecorder = null;

    const blob = new Blob(chunks, { type: chunks[0]?.type || "audio/webm" });
    chunks = [];
    if (blob.size === 0) {
      recordingGeneration = Math.max(0, recordingGeneration - 1);
      setStatus("No audio was captured. Tier was not counted.", true);
      playAgainBtn.hidden = true;
      refreshTierHint();
      return;
    }

    lastBlob = blob;
    lastPlaybackGeneration = genThisTake;
    playAgainBtn.hidden = false;
    const p = playbackProfileForGeneration(genThisTake);
    setStatus(`Playing tier ${genThisTake} (${p.label}) — Web Audio distortion.`);

    playBlobWithDistortion(blob, genThisTake).catch((err) => {
      console.error(err);
      setStatus("Playback was blocked or failed. Try “Play again”.", true);
    });
  });

  mediaRecorder.start();
  recordBtn.textContent = "Stop recording";
  recordBtn.setAttribute("aria-pressed", "true");
  if (tierDisplayEl) {
    tierDisplayEl.innerHTML = `Recording this take at <strong>tier ${genThisTake}</strong>.`;
  }
  setStatus(`Recording take ${genThisTake}. Stop when done — playback runs through the distortion preset for this tier.`);
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    mediaRecorder.stop();
  }
  recordBtn.textContent = "Start recording";
  recordBtn.setAttribute("aria-pressed", "false");
}

recordBtn.addEventListener("click", async () => {
  if (recordBtn.getAttribute("aria-pressed") === "true") {
    stopRecording();
    return;
  }
  try {
    await getAudioContext().resume();
    await startRecording();
  } catch (err) {
    console.error(err);
    stopMicTracks();
    setStatus(
      err.name === "NotAllowedError"
        ? "Microphone access was denied. Allow the microphone and try again."
        : "Could not access the microphone. Use HTTPS or localhost.",
      true
    );
  }
});

playAgainBtn.addEventListener("click", async () => {
  if (!lastBlob) return;
  try {
    await getAudioContext().resume();
    setStatus(`Replay — tier ${lastPlaybackGeneration} distortion preset.`);
    await playBlobWithDistortion(lastBlob, lastPlaybackGeneration);
  } catch (err) {
    console.error(err);
    setStatus("Playback failed.", true);
  }
});

if (resetTierBtn) {
  resetTierBtn.addEventListener("click", () => {
    recordingGeneration = 0;
    lastPlaybackGeneration = 1;
    refreshTierHint();
    setStatus(
      "Distortion reset to tier 1: your next recording starts at the mildest preset. " +
        (lastBlob
          ? "“Play again” will use tier 1 on your last clip."
          : "Record a new take when you’re ready.")
    );
  });
}

refreshTierHint();

window.addEventListener("beforeunload", () => {
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    mediaRecorder.stop();
  }
  stopMicTracks();
  stopActivePlayback();
  revokeLastUrl();
  if (audioContext) {
    audioContext.close();
  }
});
