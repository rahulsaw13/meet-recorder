// Service worker for Meet Recorder + PulseEngine v3.1
// Opens the side panel and cleanly bridges messages without duplicate re-broadcasts.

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

  // Note: In Chrome MV3, chrome.runtime.sendMessage from content.js ALREADY reaches
  // the open Side Panel directly. We do NOT re-broadcast here to prevent 2x duplicates!
  return false;
});
