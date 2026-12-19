/* Tests for popup-status.js — what the toolbar popup says about each download.
   Run all tests with:  node --test "test/*.test.js"  */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { makeDownload, plain } = require("./fake-firefox");

// Load settings.js and popup-status.js the same way popup.html does.
const sandbox = {};
vm.createContext(sandbox);
for (const file of ["settings.js", "popup-status.js"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), sandbox, { filename: file });
}
const run = (code) => vm.runInContext(code, sandbox);
const DEFAULTS = plain(run("DEFAULT_SETTINGS"));
const NOW = Date.parse("2026-10-28T23:30:00Z");

function describe(item, entry, options = {}) {
  const settings = options.settings || DEFAULTS;
  const online = options.online !== false;
  return plain(run("describeDownload")(item, entry, settings, online, NOW));
}

/* ---------- wording ---------------------------------------------------------- */

test("a running download says it's being watched", () => {
  const info = describe(makeDownload({ state: "in_progress", error: undefined }), undefined);
  assert.equal(info.kind, "ok");
  assert.equal(info.status, "Downloading");
  assert.equal(info.button, null);
});

test("a retrying download shows the try count and when the next try is", () => {
  const info = describe(makeDownload(), { attempts: 3, nextTryAt: NOW + 16000 });
  assert.equal(info.status, "Try 3 of 30");
  assert.equal(info.detail, "Next try in about 16s.");
});

test("the try count uses the user's own MAX_ATTEMPTS", () => {
  const info = describe(makeDownload(), { attempts: 3, nextTryAt: NOW + 240000 }, {
    settings: { ...DEFAULTS, MAX_ATTEMPTS: 100 }
  });
  assert.equal(info.status, "Try 3 of 100");
  assert.equal(info.detail, "Next try in about 4 min.");
});

test("offline: says it's waiting, and that offline time isn't counted", () => {
  const info = describe(makeDownload(), { attempts: 2, nextTryAt: 0 }, { online: false });
  assert.equal(info.kind, "waiting");
  assert.match(info.detail, /doesn't count/);
});

test("left-alone downloads explain why and offer 'Resume it'", () => {
  const cancelled = describe(makeDownload({ error: "USER_CANCELED" }), { respectUser: true, why: "user-canceled" });
  assert.equal(cancelled.detail, "Looks like you cancelled it.");
  assert.equal(cancelled.button, "Resume it");

  const paused = describe(makeDownload({ paused: true }), { respectUser: true, why: "user-paused" });
  assert.equal(paused.button, "Resume it");
});

test("a download it gave up on says why, and offers 'Try again'", () => {
  const info = describe(makeDownload(), {
    respectUser: true,
    why: "gave-up",
    reason: "failed 30 times in a row while online"
  });
  assert.equal(info.kind, "attention");
  assert.equal(info.detail, "It failed 30 times in a row while online.");
  assert.equal(info.button, "Try again");
});

test("a too-big download offers to restart it from 0", () => {
  const info = describe(makeDownload({ canResume: false }), { respectUser: true, why: "too big to auto-restart" });
  assert.equal(info.button, "Restart from 0");
});

test("a permanent error names Firefox's error code", () => {
  const info = describe(makeDownload({ error: "FILE_NO_SPACE" }), { respectUser: true, why: "permanent" });
  assert.match(info.detail, /FILE_NO_SPACE/);
});

test("downloads being retried or waited on offer 'Leave it alone'", () => {
  const retrying = describe(makeDownload(), { attempts: 3, nextTryAt: NOW + 16000 });
  assert.equal(retrying.button, "Leave it alone");
  assert.equal(retrying.action, "ignore");

  const offline = describe(makeDownload(), { attempts: 0 }, { online: false });
  assert.equal(offline.action, "ignore");
});

test("every 'please retry' button is a resume action", () => {
  for (const why of ["user-canceled", "user-paused", "user-ignored", "gave-up", "too big to auto-restart", "permanent"]) {
    const info = describe(makeDownload(), { respectUser: true, why });
    assert.equal(info.action, "resume", why);
  }
});

test("a download you asked to leave alone says so, even while it's running", () => {
  const running = describe(makeDownload({ state: "in_progress", error: undefined }), {
    respectUser: true,
    why: "user-ignored"
  });
  assert.equal(running.status, "Downloading — not watched");
  assert.equal(running.button, "Watch it again");
});

/* ---------- which downloads are listed --------------------------------------- */

test("finished downloads, replaced ones and old stopped ones are hidden", () => {
  const hour = 60 * 60 * 1000;
  const iso = (ms) => new Date(ms).toISOString();
  const items = [
    makeDownload({ id: 1, state: "in_progress", startTime: iso(NOW - 3 * hour) }),
    makeDownload({ id: 2, state: "complete", startTime: iso(NOW - hour) }),
    makeDownload({ id: 3, startTime: iso(NOW - 2 * hour) }), // stopped, recent
    makeDownload({ id: 4, startTime: iso(NOW - 48 * hour) }), // stopped, old, unknown
    makeDownload({ id: 5, startTime: iso(NOW - 48 * hour) }), // stopped, old, but known
    makeDownload({ id: 6, startTime: iso(NOW - hour) }) // replaced by a restart
  ];
  const state = { 5: { respectUser: true }, 6: { abandoned: true } };
  const shown = plain(run("pickDownloads")(items, state, NOW)).map((item) => item.id);
  assert.deepEqual(shown, [3, 1, 5]); // newest first
});

/* ---------- small helpers ---------------------------------------------------- */

test("sizes and waits are written the way people say them", () => {
  assert.equal(run("formatBytes(1536)"), "2 KB");
  assert.equal(run("formatBytes(12.7 * 1024 * 1024)"), "12.7 MB");
  assert.equal(run("formatBytes(1024 * 1024 * 1024)"), "1.0 GB");
  assert.equal(run("formatWait(9000)"), "9s");
  assert.equal(run("formatWait(150000)"), "3 min");
  assert.equal(run("formatWait(2 * 3600000)"), "2 h");
});

/* ---------- auto-resume switched off ---------------------------------------- */

const OFF = { ...DEFAULTS, AUTO_RESUME_ENABLED: false };

test("switched off: a stopped download says it won't be resumed", () => {
  const info = describe(makeDownload(), { attempts: 2, nextTryAt: NOW + 5000 }, { settings: OFF });
  assert.equal(info.status, "Not resuming");
  assert.match(info.detail, /switched off/);
});

test("switched off: a running download doesn't claim it's being watched", () => {
  const info = describe(makeDownload({ state: "in_progress", error: undefined }), undefined, { settings: OFF });
  assert.match(info.detail, /off/);
  assert.doesNotMatch(info.detail, /Being watched/);
});

test("switched off: 'left alone' downloads still explain themselves", () => {
  const info = describe(makeDownload({ error: "USER_CANCELED" }), { respectUser: true, why: "user-canceled" }, {
    settings: OFF
  });
  assert.equal(info.status, "Left alone");
});
