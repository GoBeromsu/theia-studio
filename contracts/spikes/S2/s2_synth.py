"""S2: build synthetic fixtures with known text and known phrase boundaries.

macOS `say` renders each phrase with 700 ms of digital silence between phrases,
so phrase onsets/offsets are exact under ffmpeg silencedetect and the text of
every phrase is known. Used to (a) sanity-check the energy-boundary method on
clean audio and (b) measure Korean and mixed Korean-English behaviour, because
the owner's recording is English speech with a single Korean word.

Writes media/synth-<name>.wav (16 kHz mono) and media/synth-<name>.phrases.json.
Usage: .venv/bin/python contracts/spikes/S2/s2_synth.py
"""

import json
import os
import subprocess

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
MEDIA = os.path.join(ROOT, "media")

FIXTURES = {
    "en": ("Samantha", [
        "Today I made a diagram about the Nvidia news",
        "the board met two days ago",
        "and the chief executive resigned yesterday",
        "Google, Amazon, Microsoft and Meta build their own chips",
        "so the supply chain is changing quickly",
        "thank you for watching",
    ]),
    "ko": ("Yuna", [
        "오늘은 엔비디아 소식을 그림으로 정리해 봤어요",
        "이사회가 이틀 전에 열렸고",
        "최고경영자가 어제 물러났습니다",
        "구글과 아마존과 마이크로소프트가 직접 칩을 만듭니다",
        "그래서 공급망이 빠르게 바뀌고 있어요",
        "봐 주셔서 감사합니다",
    ]),
    "mix": ("Yuna", [
        "오늘은 NVIDIA 뉴스를 Excalidraw로 정리했어요",
        "DeepSeek 모델로 diagram을 만들었고",
        "Google TPU랑 AWS Trainium이 경쟁자예요",
        "OpenCode에서 token generation speed가 정말 빨라요",
        "productivity가 두 배 정도 올라갔습니다",
        "구독과 좋아요 부탁드려요",
    ]),
}


def main() -> None:
    os.makedirs(MEDIA, exist_ok=True)
    for name, (voice, phrases) in FIXTURES.items():
        aiff = os.path.join(MEDIA, f"synth-{name}.aiff")
        wav = os.path.join(MEDIA, f"synth-{name}.wav")
        text = "[[slnc 500]] " + " [[slnc 700]] ".join(phrases) + " [[slnc 500]]"
        subprocess.run(["say", "-v", voice, "-o", aiff, text], check=True)
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", aiff, "-ac", "1", "-ar", "16000",
                        "-c:a", "pcm_s16le", wav], check=True)
        os.remove(aiff)
        with open(os.path.join(MEDIA, f"synth-{name}.phrases.json"), "w", encoding="utf-8") as f:
            json.dump({"voice": voice, "phrases": phrases}, f, ensure_ascii=False, indent=1)
        print(name, voice, wav)


if __name__ == "__main__":
    main()
