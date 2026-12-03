/*
 * Chrome closes an action popup the moment anything else is clicked, and no
 * extension can stop that. The toolbar button therefore opens the same page in
 * a small window of its own: it looks the same, but a click anywhere else on
 * the screen no longer closes it, and the panel stays open while a download runs.
 */

const PAGE = chrome.runtime.getURL('popup.html?window=1');

/** Focuses the open panel, or opens one when there is none. */
async function show() {
  const open = await chrome.windows.getAll({ populate: true, windowTypes: ['popup'] });
  for (const win of open) {
    const ours = (win.tabs ?? []).some((tab) => String(tab.url ?? '').startsWith(PAGE));
    if (ours) {
      await chrome.windows.update(win.id, { focused: true });
      return;
    }
  }
  await chrome.windows.create({
    url: PAGE,
    type: 'popup',
    width: 404,
    height: 668,
  });
}

chrome.action.onClicked.addListener(() => {
  show().catch(() => {});
});

// The first click after installation opens the panel, so the tool is not
// mistaken for a button that does nothing.
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') show().catch(() => {});
});
