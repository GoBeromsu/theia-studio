# 011 gitignore-media-anchor

- Requested by: WS3
- Contract(s): none (repository rules: root `.gitignore`, owned by W0a; plan 4.4)
- Affected workstreams: WS3, W0a
- Provisional contract settled: none

## Reason

The root `.gitignore` line `media/` has no leading slash. Git therefore ignores every directory named `media`, so it also ignores WS3's owned folder `tools/media/`:

```
$ git check-ignore -v tools/media/pyproject.toml
.gitignore:6:media/	tools/media/pyproject.toml
```

The rule is only meant to keep recordings, renders, proxies and model caches out of git, and those live in the top-level `media/` folder (plan 4.4, the WS3 and W0b briefs). A nested `.gitignore` cannot undo this, because git never looks inside a directory that is already ignored. WS3 had to commit `tools/media/` with `git add -f`, and every new file there needs `-f` too.

## Proposed change

In the root `.gitignore`, replace `media/` with `/media/`.

## Compatibility

- **WS3:** nothing to change. The files are already tracked, and new files no longer need `-f`.
- **W0a:** one-line edit. The top-level `media/` stays ignored: `git check-ignore media/fixture-60s.mp4` still matches.

## Status

Accepted. Applied in `5254155` (`/media/`, plus `/artifacts/` for the `pnpm ic1` output). Notified: all workstreams through `docs/IC1.md`.
