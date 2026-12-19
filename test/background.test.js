/* Tests for background.js — what the extension does with broken downloads,
   and whether it picks up settings changes.
   Run all tests with:  node --test "test/*.test.js"  */

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadExtension, makeDownload, plain, flush } = require("./fake-firefox");

const MB = 1024 * 1024;

// Load the extension with some saved settings and downloads, and wait for it
// to be ready.
async function start(options = {}) {
  const ext = loadExtension(options);
  await ext.ready();
  return ext;
}

// The extension's own bookkeeping, as saved in storage.
function stateOf(ext) {
  return ext.store.autoResumeState || {};
}

/* ---------- starting up and settings ---------------------------------------- */

test("listeners are registered straight away, before settings finish loading", () => {
  // Firefox can wake the background page just to deliver one event; a
  // listener added after an await would miss it.
  const ext = loadExtension();
  assert.equal(ext.events.downloadsChanged.listeners.length, 1);
  assert.equal(ext.events.downloadsErased.listeners.length, 1);
  assert.equal(ext.events.alarm.listeners.length, 1);
  assert.equal(ext.events.storageChanged.listeners.length, 1);
  assert.equal(ext.events.connectivity.listeners.length, 1);
  assert.equal(typeof ext.domListeners.online, "function");
});

test("with nothing saved, it uses the defaults and a 30-second alarm", async () => {
  const ext = await start();
  assert.deepEqual(plain(ext.run("settings")), plain(ext.run("DEFAULT_SETTINGS")));
  assert.deepEqual(ext.calls.alarms, [{ name: "auto-resume-sweep", periodInMinutes: 0.5 }]);
});

test("saved settings are used, and invalid saved values fall back to defaults", async () => {
  const ext = await start({
    stored: { settings: { MAX_ATTEMPTS: 50, CHECK_EVERY_MINUTES: 2, MAX_RESTARTS: -4 } }
  });
  assert.equal(ext.run("settings.MAX_ATTEMPTS"), 50);
  assert.equal(ext.run("settings.MAX_RESTARTS"), 3);
  assert.deepEqual(ext.calls.alarms, [{ name: "auto-resume-sweep", periodInMinutes: 2 }]);
});

test("pressing Save applies new settings immediately", async () => {
  const ext = await start();
  await ext.browser.storage.local.set({ settings: { MAX_ATTEMPTS: 99 } });
  await flush();
  assert.equal(ext.run("settings.MAX_ATTEMPTS"), 99);
  // Interval didn't change, so the alarm is left alone.
  assert.equal(ext.calls.alarms.length, 1);
});

test("changing the check interval recreates the alarm", async () => {
  const ext = await start();
  await ext.browser.storage.local.set({ settings: { CHECK_EVERY_MINUTES: 5 } });
  await flush();
  assert.deepEqual(ext.calls.alarms.at(-1), { name: "auto-resume-sweep", periodInMinutes: 5 });
});

test("the extension's own bookkeeping writes don't touch the settings", async () => {
  const ext = await start({ stored: { settings: { MAX_ATTEMPTS: 7 } } });
  await ext.browser.storage.local.set({ autoResumeState: {} });
  await flush();
  assert.equal(ext.run("settings.MAX_ATTEMPTS"), 7);
  assert.equal(ext.calls.alarms.length, 1);
});

test("forgetDecision() clears decisions but never the settings", async () => {
  const ext = await start({
    stored: { settings: { MAX_ATTEMPTS: 7 }, autoResumeState: { 5: { respectUser: true } } }
  });
  await ext.run("forgetDecision()");
  assert.deepEqual(plain(ext.store.autoResumeState), {});
  assert.deepEqual(plain(ext.store.settings), { MAX_ATTEMPTS: 7 });
});

/* ---------- the on/off switch ------------------------------------------------ */

test("switched off: broken downloads are left alone", async () => {
  const ext = await start({
    downloads: [makeDownload()],
    stored: { settings: { AUTO_RESUME_ENABLED: false } }
  });
  await ext.run("handleBroken(1)");
  await ext.events.connectivity.fire();
  await flush();
  assert.deepEqual(ext.calls.resume, []);
});

test("switching back on resumes stopped downloads straight away", async () => {
  const ext = await start({
    downloads: [makeDownload({ id: 1 }), makeDownload({ id: 2, url: "https://example.com/b.zip" })],
    stored: { settings: { AUTO_RESUME_ENABLED: false } }
  });
  await ext.browser.storage.local.set({ settings: { AUTO_RESUME_ENABLED: true } });
  await flush();
  assert.deepEqual(ext.calls.resume.slice().sort(), [1, 2]);
});

/* ---------- waiting times ---------------------------------------------------- */

test("waiting time doubles each attempt and stops at the maximum (defaults)", async () => {
  const ext = await start();
  const waits = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ext.run(`delayForAttempt(${n})`) / 1000);
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 32, 60, 60]);
});

test("waiting time follows custom settings", async () => {
  const ext = await start({
    stored: { settings: { FIRST_RETRY_SECONDS: 5, BACKOFF_MULTIPLIER: 3, MAX_RETRY_DELAY_SECONDS: 100 } }
  });
  const waits = [1, 2, 3, 4].map((n) => ext.run(`delayForAttempt(${n})`) / 1000);
  assert.deepEqual(waits, [5, 15, 45, 100]);
});

test("a multiplier of 1 keeps every wait the same", async () => {
  const ext = await start({ stored: { settings: { FIRST_RETRY_SECONDS: 10, BACKOFF_MULTIPLIER: 1 } } });
  const waits = [1, 2, 5].map((n) => ext.run(`delayForAttempt(${n})`) / 1000);
  assert.deepEqual(waits, [10, 10, 10]);
});

/* ---------- deciding what to do with a stopped download ---------------------- */

test("a network failure while online is resumed and counted as attempt 1", async () => {
  const ext = await start({ downloads: [makeDownload()] });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, [1]);
  assert.equal(stateOf(ext)[1].attempts, 1);
});

test("while offline it waits: no resume, no strike counted", async () => {
  const ext = await start({ downloads: [makeDownload()], online: false });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, []);
  assert.equal(stateOf(ext)[1].attempts, 0);
});

test("USER_CANCELED while online is treated as you cancelling it", async () => {
  const ext = await start({ downloads: [makeDownload({ error: "USER_CANCELED" })] });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, []);
  assert.equal(stateOf(ext)[1].respectUser, true);
});

test("USER_CANCELED soon after being offline is treated as a network failure", async () => {
  const ext = await start({
    downloads: [makeDownload({ error: "USER_CANCELED" })],
    stored: { autoResumeState: { "meta:offline": { at: Date.now() - 30 * 1000, updatedAt: Date.now() } } }
  });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, [1]);
});

test("USER_CANCELED after the offline grace period has passed is left alone", async () => {
  const ext = await start({
    downloads: [makeDownload({ error: "USER_CANCELED" })],
    stored: {
      settings: { OFFLINE_GRACE_SECONDS: 10 },
      autoResumeState: { "meta:offline": { at: Date.now() - 30 * 1000, updatedAt: Date.now() } }
    }
  });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, []);
});

test("unticking 'assume I cancelled it' retries USER_CANCELED downloads", async () => {
  const ext = await start({
    downloads: [makeDownload({ error: "USER_CANCELED" })],
    stored: { settings: { ASSUME_USER_CANCELED_IS_REAL: false } }
  });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, [1]);
});

test("errors that can't fix themselves (e.g. disk full) are left alone", async () => {
  const ext = await start({ downloads: [makeDownload({ error: "FILE_NO_SPACE" })] });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, []);
  assert.equal(stateOf(ext)[1].why, "permanent");
});

test("a download you paused yourself (while online) is left alone", async () => {
  const ext = await start({
    downloads: [makeDownload({ state: "in_progress", paused: true, error: undefined })]
  });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, []);
  assert.equal(stateOf(ext)[1].why, "user-paused");
});

test("a download that already finished is ignored", async () => {
  const ext = await start({ downloads: [makeDownload({ state: "complete", error: undefined })] });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, []);
});

/* ---------- giving up -------------------------------------------------------- */

const failedThreeTimes = {
  autoResumeState: { 1: { attempts: 3, nextTryAt: 0, lastBytes: 100 * MB, updatedAt: Date.now() } }
};

test("after MAX_ATTEMPTS failures in a row it cancels and notifies", async () => {
  const ext = await start({
    downloads: [makeDownload()],
    stored: { ...failedThreeTimes, settings: { MAX_ATTEMPTS: 3 } }
  });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, []);
  assert.deepEqual(ext.calls.cancel, [1]);
  assert.equal(ext.calls.notify.length, 1);
  assert.match(ext.calls.notify[0].title, /gave up/);
});

test("making progress resets the failure count instead of giving up", async () => {
  const ext = await start({
    downloads: [makeDownload({ bytesReceived: 150 * MB })],
    stored: { ...failedThreeTimes, settings: { MAX_ATTEMPTS: 3 } }
  });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, [1]);
  assert.equal(stateOf(ext)[1].attempts, 1);
});

test("'Cancel the download' unticked: gives up without cancelling", async () => {
  const ext = await start({
    downloads: [makeDownload()],
    stored: { ...failedThreeTimes, settings: { MAX_ATTEMPTS: 3, CANCEL_WHEN_GIVING_UP: false } }
  });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.cancel, []);
  assert.equal(ext.calls.notify.length, 1);
});

test("'Show desktop notifications' unticked: no notification", async () => {
  const ext = await start({
    downloads: [makeDownload()],
    stored: { ...failedThreeTimes, settings: { MAX_ATTEMPTS: 3, SHOW_NOTIFICATIONS: false } }
  });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.cancel, [1]);
  assert.deepEqual(ext.calls.notify, []);
});

test("after giving up (without cancelling), the next check doesn't start all over again", async () => {
  // Version 2.2 and earlier forgot it had given up, so with "Cancel the
  // download" off it retried forever and re-sent the notification each time.
  const ext = await start({
    downloads: [makeDownload()],
    stored: { ...failedThreeTimes, settings: { MAX_ATTEMPTS: 3, CANCEL_WHEN_GIVING_UP: false } }
  });
  await ext.run("handleBroken(1)");
  await ext.run("handleBroken(1)");
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, []);
  assert.equal(ext.calls.notify.length, 1);
  assert.equal(stateOf(ext)[1].why, "gave-up");
});

/* ---------- "Resume it" (the popup button) and forgetDecision ---------------- */

test("'Resume it' retries a download that looked like you cancelled it", async () => {
  // Version 2.2 and earlier forgot the decision and then made it again.
  const ext = await start({ downloads: [makeDownload({ error: "USER_CANCELED" })] });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, []);

  await ext.sendMessage({ type: "resume-download", id: 1 });
  await flush();
  assert.deepEqual(ext.calls.resume, [1]);
});

test("'Resume it' only overrides once: a later cancel is respected again", async () => {
  const ext = await start({ downloads: [makeDownload({ error: "USER_CANCELED" })] });
  await ext.sendMessage({ type: "resume-download", id: 1 });
  await flush();
  assert.equal(ext.calls.resume.length, 1);
  assert.equal("override" in stateOf(ext)[1], false);
});

test("'Resume it' works on a download it gave up on", async () => {
  const ext = await start({
    downloads: [makeDownload()],
    stored: { ...failedThreeTimes, settings: { MAX_ATTEMPTS: 3, CANCEL_WHEN_GIVING_UP: false } }
  });
  await ext.run("handleBroken(1)");
  await ext.sendMessage({ type: "resume-download", id: 1 });
  await flush();
  assert.deepEqual(ext.calls.resume, [1]);
  assert.equal(stateOf(ext)[1].attempts, 1);
});

test("'Resume it' restarts a too-big download that you chose to restart", async () => {
  const ext = await start({ downloads: [makeDownload({ canResume: false, totalBytes: 6000 * MB })] });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.download, []);
  await ext.sendMessage({ type: "resume-download", id: 1 });
  await flush();
  assert.equal(ext.calls.download.length, 1);
});

test("'Leave it alone' stops retrying, and 'Resume it' undoes it", async () => {
  const ext = await start({ downloads: [makeDownload()] });
  await ext.sendMessage({ type: "stop-watching", id: 1 });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, []);
  assert.equal(stateOf(ext)[1].why, "user-ignored");

  await ext.sendMessage({ type: "resume-download", id: 1 });
  await flush();
  assert.deepEqual(ext.calls.resume, [1]);
});

test("'Retry now' skips the remaining wait, but not for left-alone downloads", async () => {
  const later = Date.now() + 5 * 60 * 1000;
  const ext = await start({
    downloads: [
      makeDownload({ id: 1 }),
      makeDownload({ id: 2, url: "https://example.com/b.zip", error: "USER_CANCELED" })
    ],
    stored: {
      autoResumeState: {
        1: { attempts: 4, nextTryAt: later, lastBytes: 100 * MB, updatedAt: Date.now() },
        2: { respectUser: true, why: "user-canceled", updatedAt: Date.now() }
      }
    }
  });
  // Without "Retry now", download 1 waits its turn.
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.resume, []);

  await ext.sendMessage({ type: "retry-now" });
  await flush();
  assert.deepEqual(ext.calls.resume, [1]);
  assert.equal(stateOf(ext)[1].attempts, 5);
});

test("a message without a proper download id never clears every decision", async () => {
  const ext = await start({ stored: { autoResumeState: { 5: { respectUser: true, updatedAt: Date.now() } } } });
  for (const id of [undefined, null, "5", 1.5]) {
    await ext.sendMessage({ type: "resume-download", id });
  }
  await ext.sendMessage({ type: "something-else" });
  assert.equal(stateOf(ext)[5].respectUser, true);
});

/* ---------- downloads that can't be resumed ---------------------------------- */

test("a small download that can't resume is restarted under its old name", async () => {
  const ext = await start({ downloads: [makeDownload({ canResume: false })] });
  await ext.run("handleBroken(1)");
  assert.deepEqual(plain(ext.calls.download), [
    { url: "https://example.com/files/big.zip", conflictAction: "uniquify", filename: "big.zip" }
  ]);
  assert.deepEqual(plain(ext.calls.erase), [{ id: 1 }]);
});

test("a private-window download is restarted as private", async () => {
  const ext = await start({ downloads: [makeDownload({ canResume: false, incognito: true })] });
  await ext.run("handleBroken(1)");
  assert.equal(ext.calls.download[0].incognito, true);
});

test("a private-window download stays private on the backup restart too", async () => {
  // The first try (with the old filename) fails, so it retries without one.
  const ext = await start({
    downloads: [makeDownload({ canResume: false, incognito: true })],
    download: (opts) => {
      if (opts.filename) throw new Error("bad filename");
      return 2000;
    }
  });
  await ext.run("handleBroken(1)");
  assert.equal(ext.calls.download.length, 2);
  assert.equal("filename" in ext.calls.download[1], false);
  assert.equal(ext.calls.download[1].incognito, true);
});

test("a normal download is not restarted as private", async () => {
  const ext = await start({ downloads: [makeDownload({ canResume: false, incognito: false })] });
  await ext.run("handleBroken(1)");
  assert.equal("incognito" in ext.calls.download[0], false);
});

test("the filename-clash setting is passed to Firefox", async () => {
  const ext = await start({
    downloads: [makeDownload({ canResume: false })],
    stored: { settings: { RESTART_CONFLICT_ACTION: "overwrite" } }
  });
  await ext.run("handleBroken(1)");
  assert.equal(ext.calls.download[0].conflictAction, "overwrite");
});

test("files over the size limit are not restarted; you get a notification", async () => {
  const ext = await start({ downloads: [makeDownload({ canResume: false, totalBytes: 6000 * MB })] });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.download, []);
  assert.match(ext.calls.notify[0].title, /attention/);
  assert.equal(stateOf(ext)[1].respectUser, true);
});

test("raising the size limit allows the big restart", async () => {
  const ext = await start({
    downloads: [makeDownload({ canResume: false, totalBytes: 6000 * MB })],
    stored: { settings: { MAX_RESTART_SIZE_MB: 10000 } }
  });
  await ext.run("handleBroken(1)");
  assert.equal(ext.calls.download.length, 1);
});

test("a size limit of 0 means no limit", async () => {
  const ext = await start({
    downloads: [makeDownload({ canResume: false, totalBytes: 50000 * MB })],
    stored: { settings: { MAX_RESTART_SIZE_MB: 0 } }
  });
  await ext.run("handleBroken(1)");
  assert.equal(ext.calls.download.length, 1);
});

test("'Restart them from the beginning' unticked: gives up instead", async () => {
  const ext = await start({
    downloads: [makeDownload({ canResume: false })],
    stored: { settings: { RESTART_WHEN_CANNOT_RESUME: false } }
  });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.download, []);
  assert.deepEqual(ext.calls.cancel, [1]);
});

test("after MAX_RESTARTS restarts of the same link it gives up", async () => {
  const ext = await start({
    downloads: [makeDownload({ canResume: false })],
    stored: {
      settings: { MAX_RESTARTS: 2 },
      autoResumeState: { "url:https://example.com/files/big.zip": { restarts: 2, updatedAt: Date.now() } }
    }
  });
  await ext.run("handleBroken(1)");
  assert.deepEqual(ext.calls.download, []);
  assert.match(ext.calls.notify[0].message, /restarted 2 times/);
});

/* ---------- several downloads at once ----------------------------------------
   Real Firefox's downloads.resume() doesn't answer until the download
   FINISHES or breaks again. Version 2.1 and earlier waited for that answer
   while holding the state lock, so only one download was rescued at a time. */

// Like real Firefox: resume() never answers while the download is running.
const resumeThatKeepsRunning = () => new Promise(() => {});

test("a running resumed download doesn't block other downloads from being rescued", async () => {
  const ext = await start({
    downloads: [makeDownload({ id: 1 }), makeDownload({ id: 2, url: "https://example.com/other.zip" })],
    resume: resumeThatKeepsRunning
  });
  await ext.run("handleBroken(1)");
  await ext.run("handleBroken(2)");
  assert.deepEqual(ext.calls.resume, [1, 2]);
});

test("when the internet comes back, ALL broken downloads are resumed, not just one", async () => {
  const ext = await start({
    downloads: [
      makeDownload({ id: 1 }),
      makeDownload({ id: 2, url: "https://example.com/b.zip" }),
      makeDownload({ id: 3, url: "https://example.com/c.zip" })
    ],
    resume: resumeThatKeepsRunning
  });
  await ext.events.connectivity.fire();
  await flush();
  assert.deepEqual(ext.calls.resume.slice().sort(), [1, 2, 3]);
});

test("a resume that breaks again is logged, not crashed on", async () => {
  const ext = await start({
    downloads: [makeDownload()],
    resume: async () => {
      throw new Error("A transfer was only partially done");
    }
  });
  await ext.run("handleBroken(1)");
  await flush();
  assert.ok(ext.logs.some((line) => line.includes("stopped again or was refused")));
  assert.equal(stateOf(ext)[1].attempts, 1);
});

/* ---------- remembered decisions stay correct over time ---------------------- */

test("after giving up, resuming it yourself means it's auto-resumed again if it breaks", async () => {
  // Used to keep the "gave up" mark forever, so a download you restarted by
  // hand was never rescued again (and the popup still said "Gave up").
  const ext = await start({
    downloads: [makeDownload()],
    stored: { ...failedThreeTimes, settings: { MAX_ATTEMPTS: 3, CANCEL_WHEN_GIVING_UP: false } }
  });
  await ext.run("handleBroken(1)");
  assert.equal(stateOf(ext)[1].why, "gave-up");

  await ext.events.downloadsChanged.fire({ id: 1, state: { previous: "interrupted", current: "in_progress" } });
  await flush();
  assert.equal(stateOf(ext)[1], undefined);

  await ext.run("handleBroken(1)"); // it broke again
  assert.deepEqual(ext.calls.resume, [1]);
});

test("'Leave it alone' still holds after you resume the download yourself", async () => {
  const ext = await start({ downloads: [makeDownload()] });
  await ext.sendMessage({ type: "stop-watching", id: 1 });
  await ext.events.downloadsChanged.fire({ id: 1, paused: { previous: true, current: false } });
  await flush();
  assert.equal(stateOf(ext)[1].why, "user-ignored");
});

test("decisions don't expire after a day; old retry bookkeeping does", async () => {
  // Used to forget "leave it alone" after 24 hours and start retrying.
  const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;
  const ext = await start({
    downloads: [makeDownload({ id: 1 })],
    stored: {
      autoResumeState: {
        1: { respectUser: true, announced: true, why: "user-ignored", updatedAt: twoDaysAgo },
        2: { attempts: 4, nextTryAt: 0, lastBytes: 0, updatedAt: twoDaysAgo }
      }
    }
  });
  await ext.events.alarm.fire({ name: "auto-resume-sweep" });
  await flush();
  assert.deepEqual(ext.calls.resume, []);
  assert.equal(stateOf(ext)[1].why, "user-ignored");
  assert.equal(stateOf(ext)[2], undefined);
});

test("'Resume it' pressed while offline still counts when the connection comes back", async () => {
  // Used to be dropped on reconnect, so a disk-full download stayed left alone.
  const ext = await start({ downloads: [makeDownload({ error: "FILE_NO_SPACE" })], online: false });
  await ext.sendMessage({ type: "resume-download", id: 1 });
  await flush();
  assert.deepEqual(ext.calls.resume, []);

  ext.run("navigator.onLine = true");
  await ext.events.connectivity.fire();
  await flush();
  assert.deepEqual(ext.calls.resume, [1]);
});

test("'Resume it' pressed while switched off doesn't linger and undo a later cancel", async () => {
  // Used to stay saved; turning back on then retried a download you'd cancelled.
  const ext = await start({
    downloads: [makeDownload({ error: "USER_CANCELED" })],
    stored: { settings: { AUTO_RESUME_ENABLED: false } }
  });
  await ext.sendMessage({ type: "resume-download", id: 1 });
  await flush();
  assert.equal(stateOf(ext)[1].override, undefined);

  await ext.browser.storage.local.set({ settings: { AUTO_RESUME_ENABLED: true } });
  await flush();
  assert.deepEqual(ext.calls.resume, []);
});

/* ---------- Firefox restarting ----------------------------------------------- */

test("when Firefox starts, decisions saved by download number are forgotten", async () => {
  // Firefox numbers downloads from 1 again each session, so last session's
  // "#5: leave it alone" would otherwise hit a different download.
  const ext = await start({
    stored: {
      autoResumeState: {
        5: { respectUser: true, why: "user-canceled", updatedAt: Date.now() },
        6: { abandoned: true, updatedAt: Date.now() },
        "url:https://example.com/files/big.zip": { restarts: 2, updatedAt: Date.now() }
      }
    }
  });
  await ext.events.startup.fire();
  assert.deepEqual(Object.keys(stateOf(ext)), ["url:https://example.com/files/big.zip"]);
  assert.equal(stateOf(ext)["url:https://example.com/files/big.zip"].restarts, 2);
});

test("after Firefox restarts, a new download with an old number is retried", async () => {
  const ext = await start({
    downloads: [makeDownload({ id: 5 })],
    stored: { autoResumeState: { 5: { respectUser: true, why: "user-canceled", updatedAt: Date.now() } } }
  });
  await ext.events.startup.fire();
  await ext.run("handleBroken(5)");
  assert.deepEqual(ext.calls.resume, [5]);
});
