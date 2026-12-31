// Service worker for Meet Recorder + PulseEngine v2.0
// Opens the side panel and bridges fast audio/transcript messages between content.js and sidepanel.js.

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'OPEN_PULSE_PANEL') {
    const tabId = sender?.tab?.id;
    const windowId = sender?.tab?.windowId;
    if (typeof tabId === 'number' && chrome.sidePanel?.open) {
      chrome.sidePanel.open({ tabId }).then(
        () => sendResponse({ ok: true }),
        () => {
          if (typeof windowId === 'number') {
            chrome.sidePanel.open({ windowId }).then(
              () => sendResponse({ ok: true }),
              (err) => sendResponse({ ok: false, error: err?.message }),
            );
          } else {
            sendResponse({ ok: false });
          }
        },
      );
      return true;
    }
  }

  // Forward Meet live captions, audio chunks, slide keyframes & status straight to the open Side Panel
  if (
    msg.type === 'PULSE_CAPTION' ||
    msg.type === 'PULSE_AUDIO_CHUNK' ||
    msg.type === 'PULSE_KEYFRAME' ||
    msg.type === 'PULSE_STATUS'
  ) {
    chrome.runtime.sendMessage(msg).catch(() => {});
  }
});
