import AVFoundation

struct MusicCrossfade {
    final class Fade: Sendable {
        let track: UInt32
        init(_ track: UInt32) { self.track = track }
    }

    private(set) var current: UInt32?
    private var pending: [UInt32: Fade] = [:]

    mutating func select(_ track: UInt32?) -> Fade? {
        if let track { pending[track] = nil }
        defer { current = track }
        guard let current, current != track else { return nil }
        let fade = Fade(current)
        pending[current] = fade
        return fade
    }

    /// A track can fade out twice before the first timer fires. Only its latest fade may pause it.
    mutating func finish(_ fade: Fade) -> UInt32? {
        guard pending[fade.track] === fade else { return nil }
        pending[fade.track] = nil
        return fade.track
    }
}

private enum AudioEvent: Sendable {
    case cue(audio_host_AudioCmd)
    case sound(Bool)
    case music(Bool)
    case fadeEnded(MusicCrossfade.Fade)
}

@MainActor
final class AudioPlayer {
    private let events: AsyncStream<AudioEvent>.Continuation

    init(files: [UInt32: URL], musicTracks: Set<UInt32>) {
        let (stream, events) = AsyncStream.makeStream(of: AudioEvent.self)
        self.events = events
        // Both preparation and playback can activate the audio session synchronously.
        // One consumer owns the players and preserves the order of cues and setting changes.
        Task.detached(priority: .userInitiated) {
            let playback = Playback(files: files, tracks: musicTracks, events: events)
            for await event in stream { playback.handle(event) }
        }
    }

    deinit { events.finish() }

    func consume(_ command: audio_host_AudioCmd) {
        events.yield(.cue(command))
    }

    func setSoundEnabled(_ enabled: Bool) {
        events.yield(.sound(enabled))
    }

    func setMusicEnabled(_ enabled: Bool) {
        events.yield(.music(enabled))
    }

    /// Turns both sound effects and music off or on.
    func setMuted(_ muted: Bool) {
        setSoundEnabled(!muted)
        setMusicEnabled(!muted)
    }
}

private final class Playback {
    private let tracks: Set<UInt32>
    private let events: AsyncStream<AudioEvent>.Continuation
    private let players: [UInt32: AVAudioPlayer]
    private var gains: [UInt32: Float] = [:]
    private var music = MusicCrossfade()
    private var master: Float = 1
    private var soundEnabled = true
    private var musicEnabled = true

    init(files: [UInt32: URL], tracks: Set<UInt32>, events: AsyncStream<AudioEvent>.Continuation) {
        assert(!Thread.isMainThread)
        self.events = events
        self.tracks = tracks
        var players = [UInt32: AVAudioPlayer]()
        for (id, url) in files {
            do {
                let player = try AVAudioPlayer(contentsOf: url)
                player.enableRate = true
                if !player.prepareToPlay() { NSLog("Cannot prepare audio cue %u", id) }
                players[id] = player
            } catch {
                NSLog("Cannot load audio cue %u: %@", id, error.localizedDescription)
            }
        }
        self.players = players
    }

    func handle(_ event: AudioEvent) {
        assert(!Thread.isMainThread)
        switch event {
        case .cue(let command):
            consume(command)
        case .sound(let enabled):
            soundEnabled = enabled
            if !enabled {
                for (id, player) in players where !tracks.contains(id) { player.pause() }
            }
        case .music(let enabled):
            musicEnabled = enabled
            if !enabled {
                for id in tracks { players[id]?.pause() }
            } else if let track = music.current {
                play(track)
            }
        case .fadeEnded(let fade):
            if let track = music.finish(fade) { players[track]!.pause() }
        }
    }

    private func play(_ id: UInt32) {
        guard tracks.contains(id) ? musicEnabled : soundEnabled else { return }
        if !players[id]!.play() { NSLog("Cannot play audio cue %u", id) }
    }

    private func setMusic(_ id: UInt32?, gain: Float, fade: TimeInterval) {
        if let transition = music.select(id) {
            let outgoing = players[transition.track]!
            outgoing.setVolume(0, fadeDuration: fade)
            gains[transition.track] = 0
            DispatchQueue.global().asyncAfter(deadline: .now() + fade) { [events] in
                events.yield(.fadeEnded(transition))
            }
        }
        guard let id else { return }
        let incoming = players[id]!
        incoming.numberOfLoops = -1
        gains[id] = gain
        // Reverse an in-progress fade from its current volume.
        if !incoming.isPlaying {
            incoming.volume = 0
            play(id)
        }
        incoming.setVolume(gain * master, fadeDuration: fade)
    }

    private func consume(_ command: audio_host_AudioCmd) {
        switch Int(command.tag) {
        case audio_host_AudioCmd_Tag_PlayOneShot:
            guard soundEnabled else { return }
            let shot = command.payload.PlayOneShot.b_0
            let id = shot.sound.id
            guard !tracks.contains(id), let player = players[id] else {
                NSLog("Unknown effect %u", id)
                return
            }
            gains[id] = shot.gain
            player.volume = shot.gain * master
            player.rate = shot.pitch
            player.pan = shot.pan
            player.currentTime = 0
            play(id)
        case audio_host_AudioCmd_Tag_SetMusic:
            let cue = command.payload.SetMusic.b_0
            guard tracks.contains(cue.track.id), players[cue.track.id] != nil else {
                NSLog("Unknown music track %u", cue.track.id)
                return
            }
            setMusic(cue.track.id, gain: cue.gain, fade: TimeInterval(cue.fade_secs))
        case audio_host_AudioCmd_Tag_StopMusic:
            setMusic(nil, gain: 0, fade: TimeInterval(command.payload.StopMusic.b_0))
        case audio_host_AudioCmd_Tag_SetMasterGain:
            master = command.payload.SetMasterGain.b_0
            for (id, gain) in gains { players[id]!.volume = gain * master }
        default:
            preconditionFailure("Unknown audio command \(command.tag)")
        }
    }
}
