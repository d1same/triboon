# Contributing to Triboon

Thank you for your interest in contributing to Triboon!

## Ways to Contribute

- **Suggest a feature:** Open a [Feature request](https://github.com/d1same/triboon/issues/new?template=feature_request.yml).
- **Report a bug:** Open a [Bug report](https://github.com/d1same/triboon/issues/new?template=bug_report.yml).
- **Report a security issue:** Never post vulnerabilities publicly — follow [SECURITY.md](SECURITY.md).
- **Submit a pull request:** Fork the repository, create a feature branch off `main`, make a focused change with tests, and open a pull request.

## Local Development

Requirements:

- Node.js 24 LTS
- `ffmpeg` / `ffprobe` on `PATH` (for remux/transcode tests and local playback)

Run the app and tests locally:

```bash
node server/index.js
npm test
```

## Project Conventions

- **Zero runtime npm dependencies in `server/`.** Keep server code pure Node.js 24 standard library.
- **Deny-by-default routing.** Every new HTTP endpoint must declare its authentication level and be covered by route-coverage tests in `test/security.test.js`.
- **Playback speed first.** Prefer source-fit -> direct play -> remux -> transcode, and avoid blocking playback startup on exhaustive background checks.
- **Tests required.** Add or update tests for every behavior change, and do not weaken or skip failing tests.
- **Privacy & secrets.** Never commit API keys, passwords, LAN IPs, keystores, signing certificates, personal media names, or `./data` contents.
