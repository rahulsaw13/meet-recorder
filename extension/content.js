// Meet Recorder: floating Record button injected into Google Meet.
// Captures the Meet tab (or whole screen) + tab/system audio + your mic, mixed into one file.
//
// HOW TO USE
//   Install: run Setup.cmd, or chrome://extensions > Developer mode > Load unpacked > this folder.
//   Record:  open or refresh Google Meet, then use the bar at the bottom-left:
//            pick "This Meet tab" or "Whole screen", keep Mic ticked, click Record,
//            choose a save location, keep "Also share tab audio" ON, and click Stop when done.
(() => {
  if (window.__meetRecorderLoaded) return;
  window.__meetRecorderLoaded = true;

  // AAC first: Windows Media Player / Films & TV play MP4+Opus as silent video
  const MIME_CANDIDATES = [
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4;codecs=avc1.640028,opus',
    'video/mp4;codecs=avc1,opus',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm'
  ];
  const pickMime = () => MIME_CANDIDATES.find(m => MediaRecorder.isTypeSupported(m)) || '';
  const extFor = mime => (mime.startsWith('video/mp4') ? 'mp4' : 'webm');

  // ---- UI (shadow DOM so Meet's CSS can't touch it) ----
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:16px;bottom:96px;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      .box { font:13px/1.3 system-ui, Segoe UI, sans-serif; color:#fff; background:rgba(32,33,36,.92);
             border-radius:12px; padding:8px; display:flex; gap:6px; align-items:center;
             box-shadow:0 4px 16px rgba(0,0,0,.4); user-select:none; }
      button { font:inherit; border:0; border-radius:8px; padding:7px 12px; cursor:pointer; color:#fff; background:#3c4043; }
      button:hover { filter:brightness(1.2); }
      [hidden] { display:none !important; }
      #rec { background:#d93025; font-weight:600; }
      select { font:inherit; background:#3c4043; color:#fff; border:0; border-radius:8px; padding:6px; }
      .dot { width:10px; height:10px; border-radius:50%; background:#d93025; animation:b 1s infinite; }
      .dot.paused { animation:none; background:#9aa0a6; }
      @keyframes b { 50% { opacity:.2; } }
      #time { font:600 13px ui-monospace, Consolas, monospace; min-width:62px; }
      #msg { max-width:260px; color:#fdd663; }
      .meter { display:flex; align-items:center; gap:3px; font-size:11px; color:#9aa0a6; }
      .meter b { display:block; width:40px; height:6px; background:#3c4043; border-radius:3px; overflow:hidden; }
      .meter i { display:block; height:100%; width:0; background:#34a853; transition:width .15s; }
      .drag { cursor:move; color:#9aa0a6; padding:0 2px; }
    </style>
    <div class="box">
      <span class="drag" title="Drag">⠿</span>
      <select id="src" title="What to record">
        <option value="tab">This Meet tab</option>
        <option value="screen">Whole screen</option>
      </select>
      <label title="Record your microphone" style="display:flex;align-items:center;gap:4px">
        <input type="checkbox" id="mic" checked> Mic
      </label>
      <button id="rec">● Record</button>
      <button id="pulse" style="background:#0ea5e9;color:#020617;font-weight:600;" title="Open PulseEngine live AI notes & diagrams">⚡ Pulse</button>
      <span class="dot" id="dot" hidden></span>
      <span id="time" hidden>00:00:00</span>
      <span class="meter" id="mSys" hidden title="Meeting audio level">Meet<b><i></i></b></span>
      <span class="meter" id="mMic" hidden title="Your mic level">Mic<b><i></i></b></span>
      <button id="pause" hidden>Pause</button>
      <button id="stop" hidden>■ Stop</button>
      <span id="msg"></span>
    </div>`;
  document.documentElement.appendChild(host);
  const $ = id => root.getElementById(id);

  // Drag handle
  root.querySelector('.drag').addEventListener('pointerdown', e => {
    const r = host.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
    const move = ev => {
      host.style.left = Math.max(0, ev.clientX - dx) + 'px';
      host.style.top = Math.max(0, ev.clientY - dy) + 'px';
      host.style.bottom = 'auto';
    };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
  });

  const say = (text, ms = 6000) => {
    $('msg').textContent = text;
    if (ms) setTimeout(() => { if ($('msg').textContent === text) $('msg').textContent = ''; }, ms);
  };

  // ---- Recording ----
  let displayStream, micStream, audioCtx, recorder, sink, timerId, elapsed = 0, lastTick = 0;
  let meters = [];
  let meetAudioBus = null;          // gain node that collects audio from Meet's own <audio> elements
  const tappedStreams = new Set();  // MediaStream ids already connected

  // Meet plays each remote speaker through an <audio> element whose srcObject is a WebRTC MediaStream.
  // Tapping those needs no "share audio" checkbox. New elements appear as people join, so this re-runs.
  function tapMeetAudio() {
    if (!meetAudioBus) return;
    document.querySelectorAll('audio, video').forEach(el => {
      const s = el.srcObject;
      if (!(s instanceof MediaStream) || tappedStreams.has(s.id) || !s.getAudioTracks().length) return;
      tappedStreams.add(s.id);
      audioCtx.createMediaStreamSource(s).connect(meetAudioBus);
    });
  }

  // Live level bar so you can see audio is actually flowing into the recording
  function addMeter(sourceNode, el) {
    const an = audioCtx.createAnalyser();
    an.fftSize = 512;
    sourceNode.connect(an);
    const buf = new Float32Array(an.fftSize);
    meters.push(() => {
      an.getFloatTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v));
      el.querySelector('i').style.width = Math.min(100, peak * 250) + '%';
    });
    el.hidden = false;
  }

  function stamp() {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
  }

  function meetCode() {
    const m = location.pathname.match(/[a-z]{3}-[a-z]{4}-[a-z]{3}/);
    return m ? m[0] : 'meet';
  }

  // Streams chunks to disk if the user picks a file; otherwise buffers and downloads on stop
  async function makeSink(name, mime) {
    if (window.showSaveFilePicker) {
      try {
        const ext = '.' + extFor(mime);
        const fh = await window.showSaveFilePicker({
          suggestedName: name,
          startIn: 'videos',
          types: [{ description: 'Video', accept: { [mime.split(';')[0] || 'video/webm']: [ext] } }]
        });
        const w = await fh.createWritable();
        let chain = Promise.resolve();
        return {
          write: b => { chain = chain.then(() => w.write(b)); },
          close: () => chain.then(() => w.close()).then(() => say('Saved ✔'))
        };
      } catch (e) {
        if (e.name === 'AbortError') throw e;
      }
    }
    const chunks = [];
    return {
      write: b => chunks.push(b),
      close: async () => {
        const url = URL.createObjectURL(new Blob(chunks, { type: chunks[0]?.type }));
        const a = Object.assign(document.createElement('a'), { href: url, download: name });
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        say('Downloaded ✔');
      }
    };
  }

  function setRecordingUI(on) {
    $('rec').hidden = on; $('src').hidden = on; $('mic').parentElement.hidden = on;
    $('dot').hidden = !on; $('time').hidden = !on; $('pause').hidden = !on; $('stop').hidden = !on;
    $('pause').textContent = 'Pause'; $('dot').classList.remove('paused');
  }

  async function start() {
    const mime = pickMime();
    // Create + resume the mixer inside the click; created after the dialogs it can stay suspended and record silence
    audioCtx = new AudioContext();
    audioCtx.resume();
    try {
      sink = await makeSink(`${meetCode()}_${stamp()}.${extFor(mime)}`, mime);
    } catch {
      audioCtx.close(); audioCtx = null;
      return; // user cancelled the save dialog
    }

    try {
      const wantTab = $('src').value === 'tab';
      displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
        preferCurrentTab: wantTab,
        selfBrowserSurface: 'include',
        systemAudio: 'include',
        monitorTypeSurfaces: wantTab ? 'exclude' : 'include'
      });

      if (audioCtx.state !== 'running') await audioCtx.resume();
      const dest = audioCtx.createMediaStreamDestination();
      const sysAudio = displayStream.getAudioTracks();
      if (sysAudio.length) {
        const src = audioCtx.createMediaStreamSource(new MediaStream(sysAudio));
        src.connect(dest);
        addMeter(src, $('mSys'));
      } else {
        // Share dialog gave no audio: pull it from Meet's players directly
        meetAudioBus = audioCtx.createGain();
        meetAudioBus.connect(dest);
        addMeter(meetAudioBus, $('mSys'));
        tapMeetAudio();
        say(tappedStreams.size ? 'Meeting audio taken directly from Meet ✔' : 'Waiting for meeting audio…');
      }

      if ($('mic').checked) {
        // Meet already has mic permission on this origin, so no extra prompt
        micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        const src = audioCtx.createMediaStreamSource(micStream);
        src.connect(dest);
        addMeter(src, $('mMic'));
      }
      if (audioCtx.state !== 'running') say('⚠ Audio engine is ' + audioCtx.state + '. Click the page once.', 0);

      const stream = new MediaStream([...displayStream.getVideoTracks(), ...dest.stream.getAudioTracks()]);
      recorder = new MediaRecorder(stream, { mimeType: mime || undefined, videoBitsPerSecond: 4_000_000, audioBitsPerSecond: 128000 });
      const s = sink;
      recorder.ondataavailable = e => { if (e.data.size) s.write(e.data); };
      recorder.done = new Promise(res => { recorder.onstop = () => s.close().then(res); });
      recorder.start(1000);

      displayStream.getVideoTracks()[0].addEventListener('ended', stop);

      setRecordingUI(true);
      elapsed = 0; lastTick = Date.now();
      timerId = setInterval(tick, 200);
      tick();
    } catch (e) {
      say('Could not start: ' + e.message);
      cleanup();
    }
  }

  function tick() {
    const now = Date.now();
    if (recorder?.state === 'recording') elapsed += now - lastTick;
    lastTick = now;
    if (audioCtx?.state === 'suspended') audioCtx.resume();
    meters.forEach(m => m());
    tapMeetAudio();
    const t =Math.floor(elapsed / 1000), p = n => String(n).padStart(2, '0');
    $('time').textContent = `${p(Math.floor(t / 3600))}:${p(Math.floor(t / 60) % 60)}:${p(t % 60)}`;
  }

  function togglePause() {
    if (!recorder) return;
    if (recorder.state === 'paused') { recorder.resume(); $('pause').textContent = 'Pause'; $('dot').classList.remove('paused'); }
    else { recorder.pause(); $('pause').textContent = 'Resume'; $('dot').classList.add('paused'); }
  }

  async function stop() {
    if (!recorder) return;
    const r = recorder; recorder = null;
    clearInterval(timerId);
    if (r.state !== 'inactive') r.stop();
    say('Saving…', 0);
    await r.done;
    cleanup();
  }

  function cleanup() {
    [displayStream, micStream].forEach(s => s?.getTracks().forEach(t => t.stop()));
    displayStream = micStream = null;
    audioCtx?.close(); audioCtx = null;
    meters = [];
    meetAudioBus = null;
    tappedStreams.clear();
    $('mSys').hidden = true; $('mMic').hidden = true;
    setRecordingUI(false);
  }

  // Leaving the call or closing the tab finalises the file instead of losing it
  addEventListener('pagehide', () => { if (recorder) recorder.stop(); if (pulseActive) stopPulse(); });
  addEventListener('beforeunload', e => { if (recorder) { e.preventDefault(); e.returnValue = ''; } });

  // ---- PulseEngine Self-Contained Bridge v3.1 (Murphy's-Law Hardened) ----
  let pulseActive = false, pulseStarting = false, pulseCtx = null, pulseMic = null, pulseBus = null;
  let pulseCallAn = null, pulseMicAn = null;
  let pulseTimer = null, pulseMeterTimer = null, pulseFrameTimer = null, pulseHeartbeatTimer = null;
  let pulsePrevThumb = null, pulsePeak = 0, pulseRec = null;
  let pulseCallLevel = 0, pulseMicLevel = 0, pulseChunksSent = 0, pulseChunksSkipped = 0, pulseChunkSeq = 0;
  let pulseCaptionsCount = 0;
  let captionObserver = null, captionFlushTimer = null, lastCaptionKey = '';
  const seenCaptionLines = new Set();
  const pulseTapped = new Set();
  const SILENCE_THRESHOLD = 0.004; // sensitive enough for quiet laptop & Bluetooth mics

  function safeSend(msg) {
    try {
      if (!chrome?.runtime?.id) {
        say('Extension updated — press F5 to refresh this Meet tab!', 0);
        if (pulseActive) stopPulse(true);
        return false;
      }
      chrome.runtime.sendMessage(msg).catch(() => {});
      return true;
    } catch {
      say('Extension updated — press F5 to refresh this Meet tab!', 0);
      if (pulseActive) stopPulse(true);
      return false;
    }
  }

  function peakFromAnalyser(an, buf) {
    if (!an) return 0;
    an.getFloatTimeDomainData(buf);
    let peak = 0;
    for (let i = 0; i < buf.length; i++) {
      const a = Math.abs(buf[i]);
      if (a > peak) peak = a;
    }
    return peak;
  }

  function isMeetCcOn() {
    return Boolean(
      document.querySelector('button[aria-label*="Turn off captions" i]') ||
      document.querySelector('button[aria-label*="captions (c)" i][aria-pressed="true"]') ||
      document.querySelector('div.a4cQT, div.iOzk7')
    );
  }

  // Reads FREE speaker-labeled live captions straight from Google Meet's DOM (zero server, zero API cost!).
  function readMeetCaptions() {
    const containers = document.querySelectorAll('[aria-live="polite"], [aria-live="assertive"], div.a4cQT, div.iOzk7');
    containers.forEach(container => {
      if (host.contains(container)) return;
      const blocks = container.querySelectorAll('div[jsname], div.nMcdL, div.TBMuR');
      const items = blocks.length ? blocks : [container];
      items.forEach(node => {
        const text = (node.innerText || '').trim();
        if (!text || text.length < 3 || text.length > 600) return;
        const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
        if (!lines.length) return;
        let speaker = 'Speaker';
        let spoken = text;
        if (lines.length >= 2 && lines[0].length <= 42 && !lines[0].endsWith('.')) {
          speaker = lines[0];
          spoken = lines.slice(1).join(' ');
        }
        if (spoken.length < 3) return;
        if (/^(you|your presentation|turn on captions|captions are|live captions|no one else is here)/i.test(spoken)) return;
        const key = `${speaker}:${spoken}`;
        if (key === lastCaptionKey || seenCaptionLines.has(key)) return;
        if (seenCaptionLines.size > 400) seenCaptionLines.clear();
        seenCaptionLines.add(key);
        lastCaptionKey = key;
        pulseCaptionsCount++;
        safeSend({ type: 'PULSE_CAPTION', id: `${Date.now()}-${pulseCaptionsCount}`, speaker, text: spoken });
      });
    });
  }

  function tryEnableMeetCaptions() {
    const ccBtn =
      document.querySelector('button[aria-label*="Turn on captions" i]') ||
      document.querySelector('button[aria-label*="captions (c)" i][aria-pressed="false"]');
    if (ccBtn) {
      ccBtn.click();
      return true;
    }
    return false;
  }

  function startCaptionWatcher() {
    seenCaptionLines.clear();
    lastCaptionKey = '';
    pulseCaptionsCount = 0;
    const autoTurned = tryEnableMeetCaptions();
    if (autoTurned) {
      say('Meet captions (CC) turned ON — FREE live transcript active ✔');
    }
    captionObserver = new MutationObserver(() => {
      if (captionFlushTimer) return;
      captionFlushTimer = setTimeout(() => {
        captionFlushTimer = null;
        if (pulseActive) readMeetCaptions();
      }, 120); // near-instant live caption delivery
    });
    captionObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    readMeetCaptions();
  }

  function stopCaptionWatcher() {
    if (captionObserver) { captionObserver.disconnect(); captionObserver = null; }
    if (captionFlushTimer) { clearTimeout(captionFlushTimer); captionFlushTimer = null; }
  }

  // Finds the largest visible video in Meet (automatically picks the shared screen/presentation!)
  function pickPresentationVideo() {
    let best = null, bestArea = 0;
    document.querySelectorAll('video').forEach(v => {
      if (!v.videoWidth || !v.videoHeight || v.readyState < 2) return;
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea && r.width >= 200 && r.height >= 120) {
        bestArea = area;
        best = v;
      }
    });
    return best;
  }

  function startPulseSlideWatcher() {
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = 64;
    thumbCanvas.height = 36;
    const thumbCtx = thumbCanvas.getContext('2d', { willReadFrequently: true });
    const fullCanvas = document.createElement('canvas');
    const fullCtx = fullCanvas.getContext('2d');
    pulsePrevThumb = null;

    const check = () => {
      if (!pulseActive || !thumbCtx || !fullCtx) return;
      const v = pickPresentationVideo();
      if (!v) return;
      try {
        thumbCtx.drawImage(v, 0, 0, 64, 36);
        const cur = thumbCtx.getImageData(0, 0, 64, 36).data;
        let changed = pulsePrevThumb === null;
        if (!changed) {
          let diffSum = 0;
          for (let i = 0; i < cur.length; i += 4) {
            diffSum += Math.abs(cur[i] - pulsePrevThumb[i]) + Math.abs(cur[i + 1] - pulsePrevThumb[i + 1]) + Math.abs(cur[i + 2] - pulsePrevThumb[i + 2]);
          }
          if (diffSum / (64 * 36 * 3) > 6) changed = true;
        }
        if (!changed) return;
        pulsePrevThumb = new Uint8ClampedArray(cur);
        const scale = Math.min(1, 1024 / v.videoWidth);
        fullCanvas.width = Math.max(1, Math.round(v.videoWidth * scale));
        fullCanvas.height = Math.max(1, Math.round(v.videoHeight * scale));
        fullCtx.drawImage(v, 0, 0, fullCanvas.width, fullCanvas.height);
        const dataUrl = fullCanvas.toDataURL('image/jpeg', 0.7);
        safeSend({ type: 'PULSE_KEYFRAME', dataUrl });
      } catch {}
    };

    setTimeout(check, 1200);
    pulseFrameTimer = setInterval(check, 3500);
  }

  function pulseTapMeetAudio() {
    if (!pulseBus || !pulseCtx) return;
    document.querySelectorAll('audio, video').forEach(el => {
      const s = el.srcObject;
      if (!(s instanceof MediaStream) || pulseTapped.has(s.id) || !s.getAudioTracks().length) return;
      pulseTapped.add(s.id);
      try {
        pulseCtx.createMediaStreamSource(s).connect(pulseBus);
      } catch {}
    });
  }

  function sendChunkToPanel(blob, peak) {
    const chunkId = `${Date.now()}-${++pulseChunkSeq}`;
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const base64 = result.split(',')[1] || '';
      if (!base64) return;
      pulseChunksSent++;
      safeSend({
        type: 'PULSE_AUDIO_CHUNK',
        chunkId,
        base64,
        mimeType: blob.type || 'audio/webm',
        peak: Math.round(peak * 1000) / 1000,
        size: blob.size,
      });
    };
    reader.readAsDataURL(blob);
  }

  function stopPulse(silent = false) {
    pulseActive = false;
    stopCaptionWatcher();
    clearTimeout(pulseTimer);
    clearInterval(pulseMeterTimer);
    clearInterval(pulseFrameTimer);
    clearInterval(pulseHeartbeatTimer);
    pulseTimer = pulseMeterTimer = pulseFrameTimer = pulseHeartbeatTimer = null;
    pulsePrevThumb = null;
    if (pulseRec && pulseRec.state !== 'inactive') { try { pulseRec.stop(); } catch {} }
    pulseRec = null;
    pulseMic?.getTracks().forEach(t => t.stop());
    pulseMic = null;
    pulseCtx?.close().catch(() => {});
    pulseCtx = null;
    pulseBus = pulseCallAn = pulseMicAn = null;
    pulseCallLevel = pulseMicLevel = 0;
    pulseTapped.clear();
    $('pulse').textContent = '⚡ Pulse';
    $('pulse').style.background = '#0ea5e9';
    $('pulse').style.color = '#020617';
    if (!silent) {
      safeSend({ type: 'PULSE_STATUS', event: 'stopped', text: 'Pulse stopped — generating final notes & flow diagram…' });
    }
  }

  async function togglePulse() {
    if (pulseStarting) return;
    if (!safeSend({ type: 'OPEN_PULSE_PANEL' })) return;
    if (pulseActive) { stopPulse(); return; }

    pulseStarting = true;
    let localCtx = null;
    try {
      pulseChunksSent = 0;
      pulseChunksSkipped = 0;
      pulseChunkSeq = 0;
      pulseCaptionsCount = 0;

      localCtx = new AudioContext();
      pulseCtx = localCtx;
      await localCtx.resume();
      if (pulseCtx !== localCtx) return; // stopped while awaiting resume

      const dest = localCtx.createMediaStreamDestination();

      // Call audio bus (Meet WebRTC <audio>/<video> elements)
      pulseBus = localCtx.createGain();
      pulseBus.connect(dest);
      pulseCallAn = localCtx.createAnalyser();
      pulseCallAn.fftSize = 512;
      pulseBus.connect(pulseCallAn);
      pulseTapMeetAudio();

      // Microphone (graceful fallback if denied or muted)
      let micOk = false;
      if ($('mic')?.checked && navigator.mediaDevices?.getUserMedia) {
        try {
          const ms = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
          if (pulseCtx !== localCtx) { ms.getTracks().forEach(t => t.stop()); return; }
          pulseMic = ms;
          const micSrc = localCtx.createMediaStreamSource(ms);
          micSrc.connect(dest);
          pulseMicAn = localCtx.createAnalyser();
          pulseMicAn.fftSize = 512;
          micSrc.connect(pulseMicAn);
          micOk = true;
        } catch (micErr) {
          say('Mic unavailable — capturing Meet audio & CC only.');
        }
      }
      if (pulseCtx !== localCtx) return;

      const callBuf = new Float32Array(512);
      const micBuf = new Float32Array(512);
      pulsePeak = 0;
      pulseMeterTimer = setInterval(() => {
        pulseTapMeetAudio();
        if (pulseCtx?.state === 'suspended') pulseCtx.resume().catch(() => {});
        const cp = peakFromAnalyser(pulseCallAn, callBuf);
        const mp = peakFromAnalyser(pulseMicAn, micBuf);
        pulseCallLevel = Math.min(100, Math.round(cp * 280));
        pulseMicLevel = Math.min(100, Math.round(mp * 280));
        const both = Math.max(cp, mp);
        if (both > pulsePeak) pulsePeak = both;
      }, 120);

      // Periodic heartbeat so Side Panel always shows live audio health even if opened late
      pulseHeartbeatTimer = setInterval(() => {
        if (!pulseActive) return;
        safeSend({
          type: 'PULSE_HEARTBEAT',
          callLevel: pulseCallLevel,
          micLevel: pulseMicLevel,
          tapped: pulseTapped.size,
          micOk,
          ccActive: isMeetCcOn(),
          audioState: pulseCtx?.state || 'closed',
          chunksSent: pulseChunksSent,
          chunksSkipped: pulseChunksSkipped,
          captionsCount: pulseCaptionsCount,
        });
      }, 600);

      const audioMime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(m => MediaRecorder.isTypeSupported(m)) || '';
      pulseActive = true;
      $('pulse').textContent = '⚡ Live';
      $('pulse').style.background = '#34d399';
      $('pulse').style.color = '#020617';
      safeSend({ type: 'PULSE_STATUS', text: 'Live! Reading FREE Meet captions + Call/Mic audio + slides (zero external server).' });
      startCaptionWatcher();
      startPulseSlideWatcher();

      const nextChunk = () => {
        if (!pulseActive) return;
        let peakInChunk = pulsePeak;
        let sawSpeech = peakInChunk >= SILENCE_THRESHOLD;
        let silentMs = 0;
        let chunkElapsedMs = 0;
        let stoppedEarly = false;
        pulsePeak = 0;
        const chunks = [];
        let r;
        try {
          r = new MediaRecorder(dest.stream, { mimeType: audioMime || undefined, audioBitsPerSecond: 40000 });
        } catch (err) {
          say('Recorder error: ' + err.message);
          return;
        }
        pulseRec = r;
        const finishChunk = () => {
          if (stoppedEarly) return;
          stoppedEarly = true;
          clearInterval(poll);
          clearTimeout(pulseTimer);
          if (r.state !== 'inactive') { try { r.stop(); } catch {} }
          nextChunk();
        };

        // Fast end-of-utterance check: flush immediately after ~450ms pause once speech was heard
        const poll = setInterval(() => {
          chunkElapsedMs += 100;
          const p = pulsePeak;
          pulsePeak = 0;
          if (p > peakInChunk) peakInChunk = p;
          if (p >= SILENCE_THRESHOLD) {
            sawSpeech = true;
            silentMs = 0;
          } else if (sawSpeech) {
            silentMs += 100;
            if (silentMs >= 450 && chunkElapsedMs >= 800) {
              finishChunk();
            }
          }
        }, 100);

        r.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
        r.onstop = () => {
          clearInterval(poll);
          if (!pulseActive && !chunks.length) return;
          const totalBytes = chunks.reduce((a, b) => a + b.size, 0);
          if (peakInChunk >= SILENCE_THRESHOLD && totalBytes > 900) {
            sendChunkToPanel(new Blob(chunks, { type: audioMime || 'audio/webm' }), peakInChunk);
          } else {
            pulseChunksSkipped++;
          }
        };
        r.start();
        pulseTimer = setTimeout(finishChunk, 2200); // max 2.2s latency even during continuous speech
      };
      nextChunk();
    } catch (e) {
      const errMsg = e?.message || String(e);
      say('Pulse error: ' + errMsg);
      safeSend({ type: 'PULSE_STATUS', event: 'error', text: 'Pulse error: ' + errMsg });
      stopPulse(true);
    } finally {
      pulseStarting = false;
    }
  }

  $('rec').onclick = start;
  $('pulse').onclick = togglePulse;
  $('pause').onclick = togglePause;
  $('stop').onclick = stop;
})();
