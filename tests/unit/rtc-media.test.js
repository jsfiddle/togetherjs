import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import media from "../../src/rtc/media.js";

const getUserMedia = vi.fn();

// Resolve each permission prompt independently, including after a hangup.
function queueCapture(deviceId) {
  const track = Object.assign(new EventTarget(), {
    enabled: true,
    getSettings: () => ({ deviceId }),
    stop: vi.fn(),
  });
  let grant, deny;
  const prompt = new Promise((resolve, reject) => {
    grant = () => resolve({ getVideoTracks: () => [track], getAudioTracks: () => [track] });
    deny = reject;
  });
  getUserMedia.mockReturnValueOnce(prompt);
  return { track, grant, deny };
}

beforeEach(() => {
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
});

afterEach(async () => {
  media.stopAll();
  await media.useDevice("audio", null);
  await media.useDevice("video", null);
  getUserMedia.mockReset();
  vi.unstubAllGlobals();
});

describe("local call devices", () => {
  it("shares overlapping camera starts and releases the one acquired track", async () => {
    const camera = queueCapture("camera");
    const first = media.startVideo();
    const second = media.startVideo();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    camera.grant();
    expect(await first).toBe(camera.track);
    expect(await second).toBe(camera.track);
    media.stopVideo();
    expect(camera.track.stop).toHaveBeenCalledTimes(1);
  });

  it("discards late grants and denials after hanging up, even across a new call", async () => {
    const old = queueCapture("old");
    const mic = queueCapture("mic");
    const video = media.startVideo();
    const audio = media.startAudio();
    media.stopAll();

    const current = queueCapture("new");
    const started = media.startVideo();
    current.grant();
    await started;
    old.grant();
    mic.deny(new Error("denied"));
    expect(await video).toBeNull();
    expect(await audio).toBeNull();
    expect(old.track.stop).toHaveBeenCalledOnce();
    expect(media.get("video")).toBe(current.track);
    expect(media.hasAudio()).toBe(false);
  });

  it("keeps the original device and preference when switching fails", async () => {
    await media.useDevice("video", "working");
    expect(getUserMedia).not.toHaveBeenCalled();
    const camera = queueCapture("working");
    const started = media.startVideo();
    camera.grant();
    await started;
    expect(getUserMedia).toHaveBeenCalledWith({ video: { deviceId: { exact: "working" } } });

    const broken = queueCapture("broken");
    const switching = media.useDevice("video", "broken");
    broken.deny(new Error("unavailable"));
    await expect(switching).rejects.toThrow("unavailable");
    expect(media.get("video")).toBe(camera.track);
    expect(camera.track.stop).not.toHaveBeenCalled();
    media.stopVideo();
    expect(media.deviceId("video")).toBe("working");
  });

  it("cancels pending replacements when capture stops", async () => {
    const camera = queueCapture("camera");
    const started = media.startVideo();
    camera.grant();
    await started;
    const replacement = queueCapture("other");
    const switching = media.useDevice("video", "other");
    media.stopVideo();
    replacement.grant();
    expect(await switching).toBeNull();
    expect(camera.track.stop).toHaveBeenCalledOnce();
    expect(replacement.track.stop).toHaveBeenCalledOnce();
    expect(media.hasVideo()).toBe(false);
  });

  it("keeps the latest mic selection and mute state through old grants and ended events", async () => {
    const mic = queueCapture("first");
    const started = media.startAudio();
    mic.grant();
    await started;
    const slow = queueCapture("second");
    const current = queueCapture("third");
    const superseded = media.useDevice("audio", "second");
    const switching = media.useDevice("audio", "third");
    expect(mic.track.stop).not.toHaveBeenCalled();
    media.setMuted(true);
    current.grant();
    expect(await switching).toBe(current.track);
    expect(current.track.enabled).toBe(false);
    expect(mic.track.stop).toHaveBeenCalledOnce();
    mic.track.dispatchEvent(new Event("ended"));
    slow.grant();
    expect(await superseded).toBeNull();
    expect(slow.track.stop).toHaveBeenCalledOnce();
    expect(media.get("audio")).toBe(current.track);
    expect(media.deviceId("audio")).toBe("third");
    current.track.dispatchEvent(new Event("ended"));
    expect(media.hasAudio()).toBe(false);
  });
});
