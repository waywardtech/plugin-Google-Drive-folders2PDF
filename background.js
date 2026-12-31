chrome.action.onClicked.addListener(async () => {
  try {
    const url = chrome.runtime.getURL('gdrive_pdf_generator.html');
    const existing = await chrome.tabs.query({ url });
    if (existing.length) {
      await chrome.tabs.update(existing[0].id, { active: true });
      await chrome.windows.update(existing[0].windowId, { focused: true });
      return;
    }
    await chrome.tabs.create({ url });
  } catch (err) {
    console.error('Failed to open Drive PDF Consolidator:', err);
  }
});
