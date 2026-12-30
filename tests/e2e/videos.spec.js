import { test, expect, openClient, startSession, peerCount } from "./fixtures.js";

async function observePlayback(page) {
  await page.evaluate(() => {
    const session = window.TogetherJS._internals.session;
    const send = session.send;
    window.playbackMessages = [];
    session.send = function (msg) {
      if (msg.type.startsWith("video-")) {
        // Keep a regression from flooding the test hub while assertions run.
        if (window.playbackMessages.length >= 5) return;
        window.playbackMessages.push(msg.type);
      }
      return send.call(this, msg);
    };
  });
}

test("camera previews stay out of page playback sync, including after reinitialize", async ({
  browser,
  hub,
  statics,
}) => {
  const page = await openClient(browser, hub, { config: { TogetherJSConfig_youtube: false } });
  await startSession(page);
  await observePlayback(page);
  await page.evaluate(() => window.TogetherJSTestSpy.rtc.startVideo());
  await page.waitForFunction(
    () => document.querySelector("#togetherjs-video-self video").videoWidth,
  );
  await page.evaluate(async () => {
    window.TogetherJS.reinitialize();
    const video = document.querySelector("#togetherjs-video-self video");
    video.pause();
    await video.play();
    // Older clients may still publish their preview's playback events.
    window.TogetherJS._internals.session.hub.emit("video-pause", {
      sameUrl: true,
      location: "#togetherjs-video-self:nth-child(1)",
      position: 0,
    });
  });
  expect(await page.locator("#togetherjs-video-self video").evaluate((v) => v.paused)).toBe(false);
  expect(await page.evaluate(() => window.playbackMessages)).toEqual([]);
  await page.context().close();
});

async function addPlayer(page) {
  await page.evaluate(async () => {
    // Ten seconds of silent mono PCM in a WAV file give the <video> a real,
    // seekable timeline without depending on a network resource or a codec.
    const samples = new Uint8Array(80000).fill(128);
    const wav = new Blob(
      [
        "RIFF",
        new Uint32Array([36 + samples.length]),
        "WAVEfmt ",
        new Uint32Array([16]),
        new Uint16Array([1, 1]),
        new Uint32Array([8000, 8000]),
        new Uint16Array([1, 8]),
        "data",
        new Uint32Array([samples.length]),
        samples,
      ],
      { type: "audio/wav" },
    );
    const player = document.createElement("video");
    player.id = "movie";
    document.body.appendChild(player);
    await new Promise((resolve, reject) => {
      player.oncanplay = resolve;
      player.onerror = () => reject(new Error(player.error.message));
      player.src = URL.createObjectURL(wav);
    });
    window.TogetherJS.reinitialize();
  });
}

test("host play, pause and seek control the other player without echoes", async ({
  browser,
  hub,
  statics,
}) => {
  const config = { TogetherJSConfig_youtube: false };
  const a = await openClient(browser, hub, { config });
  const url = await startSession(a);
  const b = await openClient(browser, hub, { url, config });
  await expect.poll(() => peerCount(a)).toBe(1);
  for (const page of [a, b]) {
    await observePlayback(page);
    await addPlayer(page);
  }

  await a.locator("#movie").evaluate((v) => v.play());
  await b.waitForFunction(() => document.querySelector("#movie").currentTime > 0.1);
  await b.locator("#movie").evaluate((v) => v.pause());
  await a.waitForFunction(() => document.querySelector("#movie").paused);

  await a.locator("#movie").evaluate((v) => (v.currentTime = 7));
  await b.waitForFunction(() => {
    const movie = document.querySelector("#movie");
    return !movie.seeking && movie.currentTime === 7;
  });

  expect(await a.evaluate(() => window.playbackMessages)).toEqual([
    "video-play",
    "video-timeupdate",
  ]);
  expect(await b.evaluate(() => window.playbackMessages)).toEqual(["video-pause"]);
  await a.context().close();
  await b.context().close();
});
