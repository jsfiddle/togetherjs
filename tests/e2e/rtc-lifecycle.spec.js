import { test, expect, openClient, startSession, peerCount } from "./fixtures.js";

const clients = [];

test.afterEach(async () => {
  await Promise.all(clients.splice(0).map((page) => page.context().close()));
});

// The lower client ID offers. Sort by the same comparison as the mesh so the
// tests exercise both roles independently of the random session IDs.
async function room(browser, hub, count = 2, options = {}) {
  const config = {
    TogetherJSConfig_youtube: false,
    TogetherJSConfig_iceServers: [{ urls: "stun:127.0.0.1:3478" }],
    ...options,
  };
  const participants = [];
  let url;
  for (let i = 0; i < count; i++) {
    const page = await openClient(browser, hub, { url, config });
    clients.push(page);
    if (!url) url = await startSession(page);
    await page.waitForFunction(() => window.TogetherJS.running);
    const id = await page.evaluate(() => window.TogetherJS._internals.session.clientId);
    participants.push({ id, page });
  }
  for (const page of clients) {
    await expect.poll(() => peerCount(page)).toBe(count - 1);
  }
  participants.sort((a, b) => (a.id < b.id ? -1 : 1));
  return participants.map(({ page }) => page);
}

function join(page) {
  return page.evaluate(() => window.TogetherJSTestSpy.rtc.startAudio());
}

function frames(page) {
  return page.evaluate(async () => {
    const { mesh } = window.TogetherJSTestSpy.rtc;
    const conn = mesh._connectionFor(mesh.peerIds()[0]);
    if (!conn) return 0;
    const stats = await conn.pc.getStats();
    let total = 0;
    for (const report of stats.values()) {
      if (report.type === "inbound-rtp" && report.kind === "video") {
        total += report.framesDecoded || 0;
      }
    }
    return total;
  });
}

async function videoCall(browser, hub, config) {
  const [caller, answerer] = await room(browser, hub, 2, config);
  await caller.evaluate(() => window.TogetherJSTestSpy.rtc.startVideo());
  await join(answerer);
  await expect.poll(() => frames(answerer)).toBeGreaterThan(1);
  return [caller, answerer];
}

test("the answering peer can hang up and immediately receive video again", async ({
  browser,
  hub,
  statics,
}) => {
  const [caller, answerer] = await videoCall(browser, hub);
  await caller.evaluate(() => {
    const { mesh } = window.TogetherJSTestSpy.rtc;
    window.original = mesh._connectionFor(mesh.peerIds()[0]);
  });
  await answerer.evaluate(async () => {
    const rtc = window.TogetherJSTestSpy.rtc;
    rtc.hangup();
    await rtc.startAudio();
  });
  await expect.poll(() => frames(answerer)).toBeGreaterThan(1);
  expect(await caller.evaluate(() => window.original.closed)).toBe(true);
  expect(await peerCount(caller)).toBe(1);
});

test("hash navigation preserves the connection and a reload releases it", async ({
  browser,
  hub,
  statics,
}) => {
  const [caller, answerer] = await videoCall(browser, hub, {
    TogetherJSConfig_includeHashInUrl: true,
  });
  await answerer.evaluate(() => {
    const { mesh } = window.TogetherJSTestSpy.rtc;
    window.original = mesh._connectionFor(mesh.peerIds()[0]);
    window.TogetherJS._internals.session.hub.on("hello", (msg) => {
      if (msg.urlHash === "#next") window.sawHash = true;
    });
  });
  await caller.evaluate(() => {
    location.hash = "next";
  });
  await answerer.waitForFunction(() => window.sawHash);
  const before = await frames(answerer);
  await expect.poll(() => frames(answerer)).toBeGreaterThan(before);
  expect(await answerer.evaluate(() => window.original.closed)).toBe(false);
  expect(await caller.evaluate(() => location.hash)).toBe("#next");
  await caller.reload();
  await answerer.waitForFunction(() => window.original.closed);
});

test("video keeps a quiet collaborator live past the hub inactivity timeout", async ({
  browser,
  hub,
  statics,
}) => {
  const [caller, answerer] = await videoCall(browser, hub);
  await answerer.evaluate(() => {
    // Wait for the real idle check to run past the shorter departure timeout.
    window.TogetherJSTestSpy.setIdleTime(750);
    window.TogetherJSTestSpy.setByeTime(500);
  });
  await answerer.waitForFunction(
    () => window.TogetherJS._internals.registry.need("peers").getAllPeers()[0].idle === "inactive",
  );
  expect(await peerCount(answerer)).toBe(1);
  const before = await frames(answerer);
  await expect.poll(() => frames(answerer)).toBeGreaterThan(before);
  await caller.evaluate(() => window.TogetherJS());
  await expect.poll(() => peerCount(answerer)).toBe(0);
});

async function delayIce(page) {
  await page.evaluate(() => {
    window.requests = [];
    window.TogetherJS.config(
      "getIceServers",
      () =>
        new Promise((resolve) => {
          window.requests.push(() => resolve([{ urls: "stun:127.0.0.1:3478" }]));
        }),
    );
  });
}

test("hangup invalidates pending ICE requests and repeated starts join only once", async ({
  browser,
  hub,
  statics,
}) => {
  const [caller] = await room(browser, hub, 3);
  await delayIce(caller);
  await caller.evaluate(() => {
    const rtc = window.TogetherJSTestSpy.rtc;
    window.transitions = [];
    rtc.mesh.on("active-change", (active) => window.transitions.push(active));
    window.joining = rtc.startAudio();
  });
  await caller.waitForFunction(() => window.requests.length === 2);
  const result = await caller.evaluate(async () => {
    const rtc = window.TogetherJSTestSpy.rtc;
    const second = rtc.mesh.start();
    rtc.hangup();
    window.requests.forEach((finish) => finish());
    await Promise.all([window.joining, second]);
    return {
      transitions: window.transitions,
      ids: rtc.mesh.peerIds(),
      active: rtc.mesh.isActive(),
    };
  });
  expect(result).toEqual({ transitions: [true, false], ids: [], active: false });
});

test("concurrent offers reserve capacity before ICE configuration resolves", async ({
  browser,
  hub,
  statics,
}) => {
  const [first, second, receiver] = await room(browser, hub, 3);
  await delayIce(receiver);
  await receiver.evaluate(() => {
    window.TogetherJS.config("maxRtcPeers", 1);
    window.TogetherJSTestSpy.rtc.mesh.on("capacity", () => {
      window.full = true;
    });
  });
  await join(receiver);
  await Promise.all([join(first), join(second)]);
  await receiver.waitForFunction(() => window.full);
  expect(await receiver.evaluate(() => window.requests.length)).toBe(1);
  await receiver.evaluate(() => window.requests[0]());
  await receiver.waitForFunction(() => {
    const { mesh } = window.TogetherJSTestSpy.rtc;
    return (
      mesh.size() === 1 && mesh._connectionFor(mesh.peerIds()[0]).connectionState === "connected"
    );
  });
});
