# IC3: review and resume

This is a public guide, not the result of a live channel run. The [offline resume test](../apps/server/test/ic3-resume.test.ts) uses generated narration and a simulated channel. This test explicitly selects fixture media: FFmpeg prepares the input, but no transcription model runs. An ordinary `--fake` run still uses the real media tools unless fixture media is selected. Separate native transcription tests use the [pinned local toolchain](../contracts/schemas/tools/transcribe.in.schema.json), including FFmpeg 9.0.2. No real upload or channel change is required.
