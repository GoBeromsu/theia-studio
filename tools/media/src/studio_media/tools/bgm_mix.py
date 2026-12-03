"""bgm-mix: mix background music under the voice track with ducking.

The track loops to the voice length, gets gain_db and is ducked further inside each ducking range (gain ramps of
DUCK_RAMP_MS). The voice is untouched; a peak limiter at -1 dBFS only acts where the sum would clip. The output has
the voice's length and channel layout at 48 kHz.
"""

from __future__ import annotations

from typing import Any

import numpy as np

from .. import audio, ffmpeg
from ..errors import ToolError
from ..runtime import Context, Result, existing

MIX_LIMIT = 10 ** (-1 / 20)


def run(inp: dict[str, Any], ctx: Context) -> Result:
    voice_path = existing(inp["voice"], "voice")
    track_path = existing(inp["track"], "track")
    a = ffmpeg.first_stream(ffmpeg.probe(voice_path), "audio")
    if a is None:
        raise ToolError(f"voice {inp['voice']} has no audio stream")
    channels = min(2, int(a["channels"]))
    voice = ffmpeg.decode_pcm(voice_path, audio.RATE, channels)
    music = ffmpeg.decode_pcm(track_path, audio.RATE, channels)
    if len(music) == 0:
        raise ToolError(f"track {inp['track']} has no audio")
    reps = -(-len(voice) // len(music))
    music = np.concatenate([music] * reps)[: len(voice)]
    env = audio.gain_envelope(len(voice), inp["ducking"]) * 10 ** (inp["gain_db"] / 20)
    mixed = voice + audio.apply_gain(music, env)
    ref, local = ctx.out_file(inp["output"])
    ffmpeg.encode_pcm(
        mixed,
        audio.RATE,
        local,
        f"aresample={audio.RATE * 4},alimiter=limit={MIX_LIMIT:.6f}:attack=5:release=50:level=disabled,aresample={audio.RATE}",
        ["-ar", str(audio.RATE)],
        "bgm mix",
    )
    return Result({"schema": "tool.bgm-mix.out/1", "mixed": ctx.file_ref(inp["output"])}, [(ref, local)])


def fixture(inp: dict[str, Any], ctx: Context) -> Result:
    ref, local = ctx.write_fixture_file(inp["output"])
    return Result({"schema": "tool.bgm-mix.out/1", "mixed": ctx.file_ref(inp["output"])}, [(ref, local)])
