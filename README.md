# Blood Audio Host

`audio_host` 0.1.0 provides a reusable command queue for Blood 0.0.24, a
headless recording service, and source adapters for Web Audio and Apple
AVAudioPlayer. Your application assigns unsigned 32-bit IDs and supplies
the audio files. No assets or external Blood dependencies are required.

## Blood

Add the package as a dependency with `allow_ffi: true` for its C exports.
Keep a queue across frames. For example, inside an application function:

```blood
let q = audio_host.AudioQueue.with_capacity(16)
q.set_master_gain(0.8)
q.set_music(audio_host.ClipId { id: 42 }, 0.5, 1.2)
q.play(audio_host.ClipId { id: 0 }, 1.0, 1.05, -0.2)
```

Pass the borrowed `q.commands()` slice through your application's host bridge.
Consume or copy it before calling `q.reset()` or otherwise changing the queue.
The bridge owns the pointer and count exchange. Reset retains capacity.

For headless tests, submit the same queue inside a provider scope:

```blood
provide { audio_host.RecordingAudioHost } {
    let state = audio_host.AudioState.new()
    let result = try audio_host.AudioHost.submit(mut state, q)
    assert(result is .Ok(3))
    assert(state.recorded().len() == 3)
}
```

The recorder validates the entire frame before updating state. It accumulates
commands until `state.clear_log()`. Direct playback expects valid commands.
Use finite values, effect gain 0–4, music and master gain 0–2, pitch greater
than 0 and at most 4, pan −1 to 1, and nonnegative fade durations in seconds.
Device volume and playback rate limits may narrow these ranges.

## C ABI

All four types have 4-byte alignment. `ClipId` contains one `uint32_t id`
(4 bytes). `OneShot` is 16 bytes and `MusicCue` is 12 bytes. Each `AudioCmd`
is 20 bytes with a `uint32_t` tag at offset 0 and a 16-byte union at offset 4.
Offsets below are bytes from the start of each command. IDs are unsigned
32-bit integers. Other payload fields are 32-bit floats. Ignore unused bytes.

| Tag | Command | +4 | +8 | +12 | +16 |
| --- | --- | --- | --- | --- | --- |
| 0 | PlayOneShot | sound ID | gain | pitch | pan |
| 1 | SetMusic | track ID | gain | fade_secs | — |
| 2 | StopMusic | fade_secs | — | — | — |
| 3 | SetMasterGain | gain | — | — | — |

`audio_command_size()` returns the stride in bytes. For a valid tag,
`audio_command_valid(const audio_host_AudioCmd *)` checks numeric parameters.
The native ABI uses host byte order. WebAssembly uses little-endian fields.

## Web

Import the adapter as an ES module. Use a numeric URL map or an array indexed
by ID. Omit `defaultMusic` to start without a track. Call `unlock` from a user
gesture. In this example `wasm` holds the instance exports and the application
provides a byte offset and command count for each frame.

```js
import { AUDIO_CMD_BYTES, createAudioPlayer } from "./hosts/web/audio.js";

const player = createAudioPlayer({
  files: { 0: effectURL, 42: trackURL },
  defaultMusic: 42,
});
startButton.addEventListener("click", player.unlock);

function playFrame(ptr, count) {
  if (wasm.audio_command_size() !== AUDIO_CMD_BYTES) throw new Error("Audio ABI mismatch");
  player.drain(wasm.memory.buffer, ptr, count);
}
```

The adapter reads the buffer synchronously and caches decoded clips.
Stopping music cancels a pending selection, including the default track.

## Apple

Generate the C declarations from the package root:

```sh
mkdir -p build
blood build audio_host --emit staticlib --emit-header build/audio_host.h -o build/libaudio_host.a
```

Import the generated header in your bridging header and include
`hosts/apple/AudioPlayer.swift` in your app target. Link the library if
calling its C functions. If the application already generates a header
containing the command types, use that header alone.

```swift
// On the main actor, retain the player across frames.
let player = AudioPlayer(files: [0: effectURL, 42: trackURL], musicTracks: [42])
for command in commands {
    player.consume(command)
}
```

Use local file URLs and reserve the IDs in `musicTracks` for looping music.
Send SetMusic to begin playback. The adapter queues command copies in order
and prepares one player per ID off the main thread. Replaying the same
effect restarts it. Missing or unreadable clips are logged and skipped.

Both adapters expose `setSoundEnabled`, `setMusicEnabled`, and `setMuted`.

## Verification

```sh
blood check && blood test && blood lint
node --check hosts/web/audio.js
# On macOS, after generating the header above
swiftc -swift-version 6 -typecheck -import-objc-header build/audio_host.h hosts/apple/AudioPlayer.swift
```

Licensed under the [MIT License](LICENSE).
