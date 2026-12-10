# dockerlint

Audit Dockerfiles offline before they become images.

A Dockerfile fails in boring, repeatable ways, and every one of them ships into
every container built from it: `:latest` makes builds unrepeatable, no `USER`
runs everything as root, a secret in `ENV` is baked into a layer forever,
`apt-get` without cleanup bloats the image, `ADD` fetches URLs by surprise, and
no `HEALTHCHECK` leaves the orchestrator blind.

## Run

Node 20+, no dependencies:

```sh
node bin/dockerlint.js check <Dockerfile>
node bin/dockerlint.js check <Dockerfile> --json --fail-on-high
node bin/dockerlint.js rules
```

## Rules

| id | severity | fires when |
|---|---|---|
| D001 | high | no `USER` instruction |
| D002 | high | base image is `:latest` or untagged |
| D003 | high | `ENV`/`ARG` looks like a secret |
| D004 | medium | `apt-get install` without cache cleanup, or `apk add` without `--no-cache` |
| D005 | medium | `ADD` used instead of `COPY` |
| D006 | medium | no `HEALTHCHECK` |
| D007 | low | no `WORKDIR` |
| D008 | low | `chmod 777` or `curl … \| sh` in `RUN` |

Scoring: 100 minus 10 per high, 5 per medium, 2 per low, floored at 0.

## Example

```sh
$ node bin/dockerlint.js check examples/clean.Dockerfile
dockerlint dockerlint/report/v1 instructions=8 stages=1
score=100 high=0 medium=0 low=0 pass=true
no findings

$ node bin/dockerlint.js check examples/sloppy.Dockerfile
score=51 high=3 medium=3 low=2 pass=false
HIGH   D001 no USER — everything runs as root
HIGH   D002 FROM node:latest
HIGH   D003 ENV SECRET_TOKEN
MEDIUM D004 apt-get without cleanup
MEDIUM D005 ADD app.tar.gz
MEDIUM D006 no HEALTHCHECK
LOW    D007 no WORKDIR
LOW    D008 curl|sh and chmod 777
```

## Tests

```sh
npm test
```

14 tests cover continuation lines, comment stripping, each rule's firing and
non-firing case, and a sloppy file that trips six findings at once.

## Limits

- Reads text only; does not resolve `ARG` values passed with `--build-arg`, so a
  tag supplied at build time reads as unpinned here.
- No base-image inspection: a pinned tag with known CVEs still passes.
- `HEALTHCHECK CMD true` satisfies the rule while checking nothing — presence,
  not correctness.
- D003 is name-based; a secret in a variable named `VALUE` is invisible.
- A clean report means the instructions are well-formed, not that the image is safe.

## License

MIT
