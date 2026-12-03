from fractions import Fraction
from pathlib import Path

from helpers import ffmpeg
from studio_media import ffmpeg as ff
from studio_media.tools.render import build_command
from studio_media.tools.extract_frames import wrap_text


def test_extract_wrap_words():
    text = "A strange animal among us"
    lines, size = wrap_text(text, 640, 360)
    assert len(lines) <= 2
    assert " ".join(lines) == text
    assert all(word in text.split() for line in lines for word in line.split())
    lines, _ = wrap_text("x" * 100, 320, 180)
    assert len(lines) == 2
    assert "".join(lines) == "x" * 100
    lines, _ = wrap_text("가나다라마바사아자차카타파하" * 4, 320, 180)
    assert len(lines) == 2
    lines, _ = wrap_text("animal " + "x" * 100, 320, 180)
    assert "animal" in lines[0].split()


def test_render_vertical_generated(tmp_path: Path):
    source = tmp_path / "source.mp4"
    master = tmp_path / "master.wav"
    ffmpeg("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=10:duration=1", "-c:v", "libx264", str(source))
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=1", str(master))
    resolved = {"duration_ms": 1000, "cold_open": None, "segments": [{"src_in_ms": 0, "src_out_ms": 1000}]}
    results = []
    for frame in ("landscape", "vertical"):
        output = tmp_path / f"{frame}.mp4"
        args, width, height = build_command(resolved, source, master, [], "final", 640, 360, Fraction(10), None, output, frame)
        if frame == "landscape":
            assert args == build_command(resolved, source, master, [], "final", 640, 360, Fraction(10), None, output)[0]
        ff.run(args, frame)
        if frame == "landscape":
            original = output.read_bytes()
            default_args = build_command(resolved, source, master, [], "final", 640, 360, Fraction(10), None, output)[0]
            ff.run(default_args, "default landscape")
            assert output.read_bytes() == original
        info = ff.probe(output)
        video = ff.first_stream(info, "video")
        assert (int(video["width"]), int(video["height"])) == (width, height)
        results.append(ff.duration_ms(info))
    assert (width, height) == (1080, 1920)
    assert results == [1000, 1000]
