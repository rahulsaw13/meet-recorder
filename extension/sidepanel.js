// PulseEngine Side Panel Plugin for Meet Recorder v3.0 (100% Self-Contained, Zero External Server)
// - Reads FREE speaker-labeled Google Meet Live Captions (CC) straight from the DOM (0 API calls, 0 server!)
// - Optional direct Audio STT fallback (Groq Whisper / Gemini Flash-Lite / OpenAI) when CC is off
// - Automatically captures presentation slides & updates running notes every ~15s
// - Automatically generates Complete Notes + Technical Flow Diagram (Mermaid) when the meeting stops

const $ = (id) => document.getElementById(id);

const PRESETS = {
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    fastModel: 'llama-3.1-8b-instant',
    smartModel: 'llama-3.3-70b-versatile',
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    fastModel: 'gemini-3.5-flash-lite',
    smartModel: 'gemini-3.5-flash-lite',
  },
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    fastModel: 'gpt-4.1-nano',
    smartModel: 'gpt-4.1-mini',
  },
};

const SYSTEM_PROMPT = `You are PulseEngine, an ultra-fast automatic meeting copilot inside Google Meet.
Your job is to turn live meeting transcripts into crisp, accurate notes and technical flow diagrams.
- Be concise, factual, and never invent names, numbers, or decisions not in the transcript.
- For Mermaid flow diagrams, output valid syntax inside a \`\`\`mermaid fenced block and always quote labels containing parentheses or punctuation: id["Label (Info)"].`;

const transcript = [];
const slideFrames = [];
const seenChunkIds = new Set();
const seenCaptionKeys = new Set();
let lastOutput = '';
let activeController = null;
let lastAutoIndex = 0;
let autoInFlight = false;
let autoTimer = null;
let lastHeartbeatAt = 0;

function nowLabel() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function setStatus(text, isErr = false) {
  const el = $('status');
  el.textContent = text;
  el.className = isErr ? 'err' : 'muted';
}

function getConfig() {
  return {
    provider: $('provider').value,
    apiKey: $('apiKey').value.trim(),
    autoLive: $('autoLive').checked,
    audioStt: $('audioStt').checked,
  };
}

function loadConfig() {
  chrome.storage.local.get(['pulse_cfg'], (res) => {
    const cfg = res?.pulse_cfg;
    if (!cfg) return;
    if (cfg.provider) $('provider').value = cfg.provider;
    if (cfg.apiKey) $('apiKey').value = cfg.apiKey;
    if (typeof cfg.autoLive === 'boolean') $('autoLive').checked = cfg.autoLive;
    if (typeof cfg.audioStt === 'boolean') $('audioStt').checked = cfg.audioStt;
  });
}

function saveConfig() {
  chrome.storage.local.set({ pulse_cfg: getConfig() }, () => {
    setStatus('Saved locally in Chrome storage.');
  });
}

function addTranscriptLine(text, tag = 'call', isCaption = false) {
  if (!text) return;
  const feed = $('feed');
  const nowMs = Date.now();
  const prev = transcript[transcript.length - 1];

  // For fast streaming CC captions, update the speaker's latest line in place
  // instead of flooding the feed with duplicate partial boxes!
  if (
    isCaption &&
    prev &&
    prev.tag === tag &&
    prev.isCaption &&
    nowMs - (prev.ts || 0) < 6000 &&
    (text.startsWith(prev.text.slice(0, Math.min(18, prev.text.length))) || prev.text.startsWith(text))
  ) {
    prev.text = text;
    prev.ts = nowMs;
    const lastDiv = feed.lastElementChild;
    if (lastDiv && lastDiv.lastElementChild) {
      lastDiv.lastElementChild.textContent = text;
    }
    feed.scrollTop = feed.scrollHeight;
  } else {
    const entry = { time: nowLabel(), tag, text, isCaption, ts: nowMs };
    transcript.push(entry);
    if (transcript.length === 1) feed.innerHTML = '';
    const div = document.createElement('div');
    div.className = 'line';
    div.innerHTML = `<div class="meta"><span>${tag.toUpperCase()}</span><span>${entry.time}</span></div>`;
    const p = document.createElement('div');
    p.textContent = text;
    div.appendChild(p);
    feed.appendChild(div);
    feed.scrollTop = feed.scrollHeight;
  }

  // Fast automatic rolling notes update (6s debounce after new speech)
  const cfg = getConfig();
  if (cfg.autoLive && cfg.apiKey && !autoTimer) {
    autoTimer = setTimeout(() => {
      autoTimer = null;
      void runAutoNotesTick();
    }, 6000);
  }
}

function addSlideFrame(dataUrl) {
  if (!dataUrl) return;
  slideFrames.push(dataUrl);
  while (slideFrames.length > 8) slideFrames.shift();
  const bar = $('slidesBar');
  bar.style.display = 'flex';
  bar.innerHTML = `<span class="muted" id="slidesLabel" style="flex-shrink:0;">Slides (${slideFrames.length})</span>`;
  slideFrames.forEach((src, i) => {
    const img = document.createElement('img');
    img.src = src;
    img.alt = `Slide ${i + 1}`;
    img.style.cssText = 'height:28px;width:48px;object-fit:cover;border-radius:4px;border:1px solid #334155;flex-shrink:0;';
    bar.appendChild(img);
  });
}

function base64ToBlob(base64, mimeType) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType || 'audio/webm' });
}

async function transcribeChunk(base64, mimeType, chunkId) {
  const cfg = getConfig();
  // Deduplicate in case a message is ever delivered twice
  if (chunkId) {
    if (seenChunkIds.has(chunkId)) return;
    seenChunkIds.add(chunkId);
    if (seenChunkIds.size > 300) seenChunkIds.clear();
  }
  // By default, use FREE Google Meet Live Captions (CC) — only call audio STT if user enabled fallback
  if (!cfg.audioStt) return;
  if (!cfg.apiKey) {
    setStatus('Paste an API key above to use Audio STT fallback, or turn on Meet CC captions (free).', true);
    return;
  }
  const start = performance.now();
  $('sttBadge').textContent = 'STT: working…';

  try {
    let text = '';
    if (cfg.provider === 'groq' || cfg.provider === 'openai') {
      const blob = base64ToBlob(base64, mimeType);
      const form = new FormData();
      form.append('file', blob, 'chunk.webm');
      form.append('model', cfg.provider === 'groq' ? 'whisper-large-v3-turbo' : 'gpt-4o-mini-transcribe');
      form.append('temperature', '0');

      const res = await fetch(`${PRESETS[cfg.provider].baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.apiKey}` },
        body: form,
      });
      if (!res.ok) {
        let detail = `STT HTTP ${res.status}`;
        try {
          const b = await res.json();
          detail = b?.error?.message || detail;
        } catch {}
        throw new Error(detail);
      }
      const json = await res.json();
      text = (json.text || '').trim();
    } else if (cfg.provider === 'gemini') {
      const model = PRESETS.gemini.fastModel;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: 'Transcribe ONLY the spoken words verbatim in plain text. If silent or noise only, output empty string.' },
                { inlineData: { mimeType: (mimeType || 'audio/webm').split(';')[0], data: base64 } },
              ],
            },
          ],
          generationConfig: { temperature: 0, maxOutputTokens: 256 },
        }),
      });
      if (!res.ok) {
        let detail = `Gemini STT HTTP ${res.status}`;
        try {
          const b = await res.json();
          const first = Array.isArray(b) ? b[0] : b;
          detail = first?.error?.message || detail;
        } catch {}
        throw new Error(detail);
      }
      const json = await res.json();
      text = (json?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
    }

    const ms = Math.round(performance.now() - start);
    $('sttBadge').textContent = `STT: ${ms}ms`;

    if (text && text.length > 1) {
      addTranscriptLine(text, 'audio');
    }
  } catch (err) {
    $('sttBadge').textContent = 'STT: err';
    setStatus(err.message || 'STT error', true);
  }
}

async function runAutoNotesTick() {
  const cfg = getConfig();
  if (!cfg.autoLive || !cfg.apiKey || autoInFlight) return;
  if (transcript.length <= lastAutoIndex) return;

  const newLines = transcript.slice(lastAutoIndex).map((t) => `[${t.time}] ${t.text}`).join('\n');
  lastAutoIndex = transcript.length;
  autoInFlight = true;

  try {
    await runInference(
      `Update the running meeting notes using the existing notes plus the new transcript lines below. Keep it concise (Key Points, Decisions, Action Items, Open Questions).\n\nEXISTING NOTES:\n${lastOutput || '(none yet)'}\n\nNEW TRANSCRIPT:\n${newLines}`,
      'notes',
      true,
    );
  } finally {
    autoInFlight = false;
  }
}

async function runFinalWrapUp() {
  const cfg = getConfig();
  if (!cfg.apiKey || transcript.length === 0) return;
  if (autoTimer) {
    clearTimeout(autoTimer);
    autoTimer = null;
  }
  const fullTranscript = transcript.map((t) => `[${t.time}] ${t.text}`).join('\n');
  await runInference(
    `The meeting has ended. Produce a THOROUGH, COMPLETE wrap-up (do NOT over-compress):\n1. **Complete Meeting Notes** — every topic, screen, field, rule, configuration option, example, module, Key Decisions, Action Items with owners/dates, and Open Questions from the transcript and slides.\n2. **Technical Flow Diagram** — if ANY technical workflow, architecture, API flow, or process was discussed, include a clean Mermaid \`\`\`mermaid flowchart block representing all steps and branches accurately. (If none was discussed, omit the diagram.)\n\nFULL MEETING TRANSCRIPT:\n${fullTranscript}`,
    'final',
    false,
  );
}

async function runInference(userPrompt, mode = 'notes', isAuto = false) {
  const cfg = getConfig();
  if (!cfg.apiKey) {
    setStatus('Paste an API key above and click Save.', true);
    return;
  }
  const preset = PRESETS[cfg.provider];
  const useSmart = mode === 'diagram' || mode === 'final';
  const model = useSmart ? preset.smartModel : preset.fastModel;

  if (activeController) activeController.abort();
  activeController = new AbortController();

  $('outTitle').textContent =
    mode === 'final'
      ? 'FINAL NOTES + FLOW DIAGRAM'
      : mode === 'diagram'
        ? 'FLOW DIAGRAM (MERMAID)'
        : isAuto
          ? 'LIVE NOTES (AUTO-UPDATING)'
          : 'MEETING NOTES';
  $('output').textContent = '';
  $('metrics').textContent = 'connecting…';

  const start = performance.now();
  let ttft = null;
  let full = '';

  const supportsVision = cfg.provider !== 'groq';
  const usableFrames = supportsVision ? slideFrames.slice(-6) : [];
  const finalPrompt =
    usableFrames.length > 0
      ? `${userPrompt}\n\nATTACHED PRESENTATION FRAMES (${usableFrames.length}): Read any slides, diagrams, tables, code, or numbers visible in these frames alongside the transcript.`
      : userPrompt;
  const userContent =
    usableFrames.length > 0
      ? [
          { type: 'text', text: finalPrompt },
          ...usableFrames.map((url) => ({ type: 'image_url', image_url: { url } })),
        ]
      : finalPrompt;

  try {
    const res = await fetch(`${preset.baseUrl}/chat/completions`, {
      method: 'POST',
      signal: activeController.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.25,
        stream: true,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
      }),
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const j = JSON.parse(payload);
          const delta = j?.choices?.[0]?.delta?.content || '';
          if (delta) {
            if (ttft === null) ttft = Math.round(performance.now() - start);
            full += delta;
            $('output').textContent = full;
            const elapsed = Math.max(50, performance.now() - start - ttft);
            const tps = Math.round((full.length / 4) / (elapsed / 1000));
            $('metrics').textContent = `${ttft}ms · ${tps} tok/s`;
          }
        } catch {}
      }
    }

    lastOutput = full;
    setStatus(
      mode === 'final'
        ? `Final wrap-up ready (${model})`
        : isAuto
          ? `Auto-updated notes (${model})`
          : `Done (${useSmart ? 'SMART' : 'FAST'} · ${model})`,
    );
  } catch (err) {
    if (!activeController.signal.aborted) {
      $('metrics').textContent = 'error';
      setStatus(err.message || 'Streaming error', true);
    }
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'PULSE_HEARTBEAT') {
    lastHeartbeatAt = Date.now();
    $('callBar').style.width = `${msg.callLevel || 0}%`;
    $('micBar').style.width = `${msg.micLevel || 0}%`;
    const cfg = getConfig();
    if (msg.ccActive && !cfg.audioStt) {
      $('sttBadge').textContent = `CC ON · ${msg.captionsCount || 0} lines`;
    } else if (cfg.audioStt) {
      $('sttBadge').textContent = `Sent ${msg.chunksSent || 0} · Quiet ${msg.chunksSkipped || 0}`;
    } else if (!msg.ccActive) {
      $('sttBadge').textContent = 'Turn on CC or STT';
    }
    return;
  }
  if (msg.type === 'PULSE_CAPTION' && msg.text) {
    const key = `${msg.speaker || 'call'}:${msg.text}`;
    if (seenCaptionKeys.has(key)) return;
    seenCaptionKeys.add(key);
    if (seenCaptionKeys.size > 400) seenCaptionKeys.clear();
    $('sttBadge').textContent = 'CC: FREE live';
    addTranscriptLine(msg.text, msg.speaker || 'call', true);
  }
  if (msg.type === 'PULSE_AUDIO_CHUNK' && msg.base64) {
    void transcribeChunk(msg.base64, msg.mimeType, msg.chunkId);
  }
  if (msg.type === 'PULSE_KEYFRAME' && msg.dataUrl) {
    addSlideFrame(msg.dataUrl);
  }
  if (msg.type === 'PULSE_STATUS') {
    if (msg.text) setStatus(msg.text, msg.event === 'error');
    if (msg.event === 'stopped') {
      $('callBar').style.width = '0%';
      $('micBar').style.width = '0%';
      if (getConfig().autoLive && transcript.length > 0) {
        setStatus('Meeting stopped — generating final notes & technical flow diagram…');
        void runFinalWrapUp();
      }
    }
  }
});

// Friendly warning if the user reloads the extension without refreshing Meet
setInterval(() => {
  if (lastHeartbeatAt > 0 && Date.now() - lastHeartbeatAt > 4000) {
    $('sttBadge').textContent = 'Paused / F5 Meet';
  }
}, 2500);

$('saveKey').onclick = saveConfig;
$('provider').onchange = saveConfig;
$('autoLive').onchange = saveConfig;
$('audioStt').onchange = saveConfig;
$('clearBtn').onclick = () => {
  transcript.length = 0;
  slideFrames.length = 0;
  seenChunkIds.clear();
  seenCaptionKeys.clear();
  lastAutoIndex = 0;
  lastOutput = '';
  $('slidesBar').style.display = 'none';
  $('feed').innerHTML = '<div class="muted">Cleared.</div>';
  $('output').textContent = 'Ready.';
};
$('notesBtn').onclick = () => {
  if (transcript.length === 0) {
    setStatus('No transcript yet — speak in Meet with CC or Audio STT fallback ON first.', true);
    return;
  }
  void runFinalWrapUp();
};
$('diagramBtn').onclick = () => {
  if (transcript.length === 0 && slideFrames.length === 0) {
    setStatus('No transcript or slides yet — start ⚡ Pulse in Meet first.', true);
    return;
  }
  const fullTranscript = transcript.map((t) => `[${t.time}] ${t.text}`).join('\n');
  void runInference(
    `Create a clear Mermaid flowchart diagram summarizing the technical workflow, architecture, or process discussed.\n\nTRANSCRIPT:\n${fullTranscript || '(use attached slides)'}`,
    'diagram',
    false,
  );
};
$('sendBtn').onclick = () => {
  const q = $('prompt').value.trim();
  if (!q) return;
  $('prompt').value = '';
  const fullTranscript = transcript.map((t) => `[${t.time}] ${t.text}`).join('\n');
  const mode = /\b(diagram|flowchart|mermaid)\b/i.test(q) ? 'diagram' : 'notes';
  void runInference(`TASK: ${q}\n\nTRANSCRIPT:\n${fullTranscript || '(no transcript yet)'}`, mode, false);
};
$('prompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('sendBtn').click();
});
$('copyOutBtn').onclick = () => {
  if (lastOutput) navigator.clipboard.writeText(lastOutput);
  setStatus('Copied output to clipboard.');
};
$('exportBtn').onclick = () => {
  const md = [
    '# Meeting Export (Meet Recorder + PulseEngine)',
    '',
    '## Notes & Flow Diagram',
    lastOutput || '(none yet)',
    '',
    '## Full Transcript',
    ...transcript.map((t) => `- **${t.time}**: ${t.text}`),
  ].join('\n');
  const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `meet-pulse-${Date.now()}.md` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};

loadConfig();
