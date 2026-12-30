/* Exercise the real dock. A live track, a connected transport and a visible
   picture are separate properties of a call. */
import { test, expect, openClient, startSession, peerCount } from "./fixtures.js";

const camera = "#togetherjs-video-button";
const microphone = "#togetherjs-audio-button";
const controls = "#togetherjs-rtc-button";
const panel = "#togetherjs-rtc-info";
const leave = "#togetherjs-rtc-hangup";
const self = "#togetherjs-video-self video";
const remote = ".togetherjs-video-tile[data-togetherjs-peer] video";
const clients = [];

test.afterEach(async () => {
  await Promise.all(clients.splice(0).map((page) => page.context().close()));
});

async function client(browser, hub, url, options = {}) {
  const config = {
    TogetherJSConfig_youtube: false,
    TogetherJSConfig_iceServers: [{ urls: "stun:127.0.0.1:3478" }],
    ...options,
  };
  const page = await openClient(browser, hub, { url, config });
  clients.push(page);
  if (!url) await startSession(page);
  await expect(page.locator("#togetherjs-dock")).toBeVisible();
  return page;
}

async function expectVideo(locator) {
  await expect(locator).toBeVisible();
  await expect.poll(() => locator.evaluate((v) => v.videoWidth)).toBeGreaterThan(0);
  const count = () => locator.evaluate((v) => v.getVideoPlaybackQuality().totalVideoFrames);
  const before = await count();
  await expect.poll(count).toBeGreaterThan(before);
}

test("camera-first join, dismissed controls and a camera restart show live video", async ({
  browser,
  hub,
  statics,
}) => {
  const a = await client(browser, hub);
  const b = await client(browser, hub, await a.evaluate(() => window.TogetherJS.shareUrl()));
  await expect.poll(() => peerCount(a)).toBe(1);
  await b.click(microphone);
  await a.click(camera);
  await expectVideo(a.locator(self));
  await expect(a.locator("#togetherjs-video-on")).toBeVisible();
  await expect(a.locator(camera)).toHaveAccessibleName("Turn off camera");
  await expect(a.locator("#togetherjs-video-empty")).toBeHidden();
  await expectVideo(b.locator(remote));
  await expect(a.locator(remote)).toHaveCount(0);

  await b.click(panel + " .togetherjs-close");
  await expect(b.locator(panel)).toBeHidden();
  await expect(b.locator(leave)).toBeVisible();
  await b.click(controls);
  await expectVideo(b.locator(remote));
  await expect(b.locator(camera)).toHaveAccessibleName("Turn on camera");

  await a.click(camera);
  await expect(a.locator(self)).toBeHidden();
  await expect(a.locator("#togetherjs-video-empty")).toBeVisible();
  await expect(b.locator(remote)).toHaveCount(0);
  await a.click(camera);
  await expectVideo(b.locator(remote));
  await a.click(leave);
  await expect(b.locator(remote)).toHaveCount(0);
  await expect(a.locator(panel)).toBeHidden();
  await expect(a.locator(leave)).toBeHidden();
});

test("the mic mutes on the second click and hangup remains reachable with the popup disabled", async ({
  browser,
  hub,
  statics,
}) => {
  const p = await client(browser, hub);
  await p.click(microphone);
  await expect(p.locator(panel)).toBeVisible();
  await p.click(microphone);
  await expect(p.locator(microphone)).toHaveAccessibleName("Unmute yourself");
  expect(await p.evaluate(() => window.TogetherJSTestSpy.rtc.media.get("audio").enabled)).toBe(
    false,
  );
  await p.check("#togetherjs-rtc-info-dismiss");
  await p.click(leave);
  await p.click(microphone);
  await expect(p.locator(microphone)).toHaveAccessibleName("Mute yourself");
  await expect(p.locator(panel)).toBeHidden();
  await p.click(leave);
  expect(await p.evaluate(() => window.TogetherJSTestSpy.rtc.media.hasAudio())).toBe(false);
});

test("a pending camera grant cannot rejoin after Leave call", async ({ browser, hub, statics }) => {
  const p = await client(browser, hub);
  await p.click(microphone);
  await expect(p.locator(panel)).toBeVisible();
  await p.evaluate(() => {
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (!constraints.video) return get(constraints);
      await new Promise((resolve) => (window.grant = resolve));
      const stream = await get(constraints);
      window.lateTrack = stream.getVideoTracks()[0];
      return stream;
    };
  });
  await p.click(camera);
  await p.waitForFunction(() => !!window.grant);
  await p.click(leave);
  await p.evaluate(() => window.grant());
  await p.waitForFunction(() => window.lateTrack?.readyState === "ended");
  const state = await p.evaluate(() => {
    const { mesh, media } = window.TogetherJSTestSpy.rtc;
    return { active: mesh.isActive(), ...media.state() };
  });
  expect(state).toEqual({ active: false, audio: false, video: false });
  await expect(p.locator(controls)).toBeHidden();
});

test("video can start without mic access and the mic can be enabled later", async ({
  browser,
  hub,
  statics,
}) => {
  const p = await client(browser, hub);
  await p.evaluate(() => {
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints.audio) {
        navigator.mediaDevices.getUserMedia = get;
        throw new DOMException("Microphone blocked", "NotAllowedError");
      }
      return get(constraints);
    };
  });
  await p.click(camera);
  await expectVideo(p.locator(self));
  expect(await p.evaluate(() => window.TogetherJSTestSpy.rtc.mesh.isActive())).toBe(true);
  await expect(p.locator(microphone)).toHaveAccessibleName("Turn on microphone");
  await p.click(microphone);
  await expect(p.locator(microphone)).toHaveAccessibleName("Mute yourself");
  await p.click(leave);
  expect(await p.evaluate(() => window.TogetherJSTestSpy.rtc.media.hasVideo())).toBe(false);
});

test("a delayed microphone grant cannot resume a cancelled camera-first join", async ({
  browser,
  hub,
  statics,
}) => {
  const p = await client(browser, hub);
  await p.evaluate(() => {
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (!constraints.audio) return get(constraints);
      await new Promise((resolve) => (window.grant = resolve));
      const stream = await get(constraints);
      window.micTrack = stream.getAudioTracks()[0];
      return stream;
    };
  });
  await p.click(camera);
  await p.waitForFunction(() => !!window.grant);
  await expect(p.locator(camera)).toHaveAccessibleName("Turn off camera");
  await p.click(leave);
  await p.evaluate(() => window.grant());
  await p.waitForFunction(() => window.micTrack?.readyState === "ended");
  expect(await p.evaluate(() => window.TogetherJSTestSpy.rtc.mesh.isActive())).toBe(false);
  await expect(p.locator(camera)).toHaveAccessibleName("Turn on camera");
});

test("a failed device switch restores the previous selection and keeps the camera playing", async ({
  browser,
  hub,
  statics,
}) => {
  const p = await client(browser, hub);
  await p.evaluate(() => {
    const devices = navigator.mediaDevices;
    const list = devices.enumerateDevices.bind(devices);
    const get = devices.getUserMedia.bind(devices);
    devices.enumerateDevices = async () => [
      ...(await list()),
      { deviceId: "busy", kind: "videoinput", label: "Camera in use" },
    ];
    devices.getUserMedia = async (constraints) => {
      if (constraints.video?.deviceId?.exact === "busy") {
        throw new DOMException("Camera in use", "NotReadableError");
      }
      return get(constraints);
    };
  });
  await p.click(camera);
  const picker = p.locator("#togetherjs-rtc-video-device");
  await picker.selectOption("busy");
  await expect(p.locator("#togetherjs-rtc-device-error")).toBeVisible();
  await expect(picker).toHaveValue("fake-video");
  await expectVideo(p.locator(self));
  expect(p.errors).toEqual([]);
});

test("disabling WebRTC takes precedence over video, including during a call", async ({
  browser,
  hub,
  statics,
}) => {
  const p = await client(browser, hub, null, { TogetherJSConfig_disableWebRTC: true });
  await expect(p.locator(camera)).toBeHidden();
  await expect(p.locator(microphone)).toBeHidden();
  await p.evaluate(() => window.TogetherJS.config("disableWebRTC", false));
  await p.click(camera);
  await expectVideo(p.locator(self));
  await p.evaluate(() => window.TogetherJS.config("disableWebRTC", true));
  await expect(p.locator(camera)).toBeHidden();
  await expect(p.locator(panel)).toBeHidden();
  expect(await p.evaluate(() => window.TogetherJSTestSpy.rtc.media.state())).toEqual({
    audio: false,
    video: false,
  });
});
