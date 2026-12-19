/* Works out WHAT to show for each download in the toolbar popup.
   popup.js does the drawing; this file only turns downloads + saved
   bookkeeping into plain words, so it can be tested on its own. */

// Where background.js keeps its bookkeeping. Must match STORAGE_KEY there.
const STATE_KEY = "autoResumeState";

const DAY_MS = 24 * 60 * 60 * 1000;

function fileName(item) {
  const parts = (item.filename || "").split(/[\\/]/);
  return parts[parts.length - 1] || "download";
}

// 1536 -> "1.5 KB", 12345678 -> "11.8 MB", 1073741824 -> "1.0 GB"
function formatBytes(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(1) + " GB";
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return Math.max(0, Math.round(bytes / 1024)) + " KB";
}

// 9000 -> "9s", 150000 -> "3 min", 7200000 -> "2 h"
function formatWait(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.round(seconds / 60) + " min";
  return Math.round(seconds / 3600) + " h";
}

// "12.7 MB of 1.0 GB", or just "12.7 MB" when the size is unknown.
function progressText(item) {
  if (item.totalBytes > 0) return `${formatBytes(item.bytesReceived)} of ${formatBytes(item.totalBytes)}`;
  return formatBytes(item.bytesReceived);
}

// Which downloads are worth showing, newest first:
//   - everything currently downloading or paused
//   - stopped ones the extension knows about, or that started in the last day
// Finished downloads, and old ones the extension replaced with a restart, are hidden.
function pickDownloads(items, state, now) {
  return items
    .filter((item) => {
      if (item.state === "complete") return false;
      const entry = state[item.id];
      if (entry && entry.abandoned) return false;
      if (item.state === "in_progress") return true;
      if (entry) return true;
      return now - Date.parse(item.startTime) < DAY_MS;
    })
    .sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime));
}

/*
  Describe one download. Returns:
    kind    "ok" | "retrying" | "waiting" | "stopped" | "attention"  (sets the colour)
    status  short headline, e.g. "Try 3 of 30"
    detail  one plain sentence
    button  label for the row's button, or null for no button
    action  what the button does: "resume" (retry it) or "ignore" (leave it alone)
*/
function describeDownload(item, entry, settings, online, now) {
  if (entry && entry.respectUser) {
    switch (entry.why) {
      case "user-canceled":
        return { kind: "stopped", status: "Left alone", detail: "Looks like you cancelled it.", button: "Resume it", action: "resume" };
      case "user-paused":
        return { kind: "stopped", status: "Left alone", detail: "Looks like you paused it.", button: "Resume it", action: "resume" };
      case "user-ignored":
        if (item.state === "in_progress" && !item.paused) {
          return {
            kind: "stopped",
            status: "Downloading — not watched",
            detail: "You asked to leave this one alone, so it won't be resumed if it breaks.",
            button: "Watch it again",
            action: "resume"
          };
        }
        return { kind: "stopped", status: "Left alone", detail: "You asked to leave this one alone.", button: "Resume it", action: "resume" };
      case "gave-up":
        return {
          kind: "attention",
          status: "Gave up",
          detail: `It ${entry.reason || "kept failing"}.`,
          button: "Try again",
          action: "resume"
        };
      case "too big to auto-restart":
        return {
          kind: "attention",
          status: "Needs you",
          detail: "It can't be resumed, and it's too big to restart from 0 automatically.",
          button: "Restart from 0",
          action: "resume"
        };
      default:
        return {
          kind: "attention",
          status: "Stopped",
          detail: `Firefox says "${item.error || "unknown error"}" — retrying won't fix that by itself (e.g. disk full).`,
          button: "Try again",
          action: "resume"
        };
    }
  }

  const enabled = settings.AUTO_RESUME_ENABLED;

  if (item.state === "in_progress" && !item.paused) {
    let detail = entry ? "Back on track after a break." : "Being watched — it'll be resumed if it breaks.";
    if (!enabled) detail = "Auto-resume is off, so it won't be resumed if it breaks.";
    return { kind: "ok", status: "Downloading", detail, button: null, action: null };
  }

  // From here on, the download is stopped.

  if (!enabled) {
    return {
      kind: "stopped",
      status: "Not resuming",
      detail: "Auto-resume is switched off. Switch it on above to resume this.",
      button: null,
      action: null
    };
  }

  if (!online) {
    return {
      kind: "waiting",
      status: "Waiting for your connection",
      detail: "It'll resume when you're back online. Time offline doesn't count as a failed try.",
      button: "Leave it alone",
      action: "ignore"
    };
  }

  if (entry && entry.attempts > 0) {
    const next = entry.nextTryAt > now ? `Next try in about ${formatWait(entry.nextTryAt - now)}.` : "Trying again any moment.";
    return {
      kind: "retrying",
      status: `Try ${entry.attempts} of ${settings.MAX_ATTEMPTS}`,
      detail: next,
      button: "Leave it alone",
      action: "ignore"
    };
  }

  return {
    kind: "retrying",
    status: "Stopped",
    detail: `It'll be looked at within ${formatWait(settings.CHECK_EVERY_MINUTES * 60 * 1000)}.`,
    button: "Leave it alone",
    action: "ignore"
  };
}
