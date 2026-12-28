# libmpv source, license, and rebuild information

Triboon for Windows dynamically links to an unmodified LGPL build of libmpv.
Triboon does not statically incorporate mpv or prevent users from replacing the
DLL with a compatible build.

## Exact distributed runtime

| Item | Locked value |
| --- | --- |
| Archive | `mpv-dev-lgpl-x86_64-20261228-git-ec8b33a694.7z` |
| Archive URL (Triboon mirror, used first) | `https://github.com/d1same/triboon/releases/download/libmpv-2026-12-28-ec8b33a694/mpv-dev-lgpl-x86_64-20261228-git-ec8b33a694.7z` |
| Archive URL (upstream, fallback) | `https://github.com/zhongfly/mpv-winbuild/releases/download/2026-12-28-ec8b33a694/mpv-dev-lgpl-x86_64-20261228-git-ec8b33a694.7z` |
| SHA-256 | `4cca8ed32be9eafc1228598416f5f3826aa14dabca00c9bf6d05da16b3d62423` |
| `libmpv-2.dll` SHA-256 | `6d98235c7dd161ec8224438334ec73228cf515bd6ff27f4455c8effd7c47990a` |
| Release | `https://github.com/zhongfly/mpv-winbuild/releases/tag/2026-12-28-ec8b33a694` |
| mpv source | `https://github.com/mpv-player/mpv/commit/ec8b33a694830f50e9eb77e98de522963db94eb4` |
| Builder workflow source | `https://github.com/zhongfly/mpv-winbuild/blob/1379aa1e4041613cf63c2b98a0bb4faddce84128/.github/workflows/mpv.yml` |
| Builder commit used by the published run | `1379aa1e4041613cf63c2b98a0bb4faddce84128` |
| Published build run | `https://github.com/zhongfly/mpv-winbuild/actions/runs/52290477084` |

The selected archive is the baseline x86-64 LGPL variant, not the GPL or
x86-64-v3 variant. Its release records Clang as the compiler. The Triboon
workflow pins both its immutable URLs and SHA-256 and verifies the digest before
using any file from the archive.

`zhongfly/mpv-winbuild` deletes its releases after about five weeks, so Triboon
keeps a byte-identical copy of the same archive as the only asset of the
prerelease `libmpv-2026-12-28-ec8b33a694` in `d1same/triboon`. That prerelease
is never marked latest and is not a Triboon release. The build tries the mirror
first and the upstream URL second; every copy must match the SHA-256 above.

When repinning: update the archive name, both URLs, and both hashes in
`scripts/build-package.ps1` and this file, then run
`scripts/mirror-libmpv.ps1` before tagging. It downloads the upstream archive,
checks the pinned SHA-256, publishes the mirror prerelease, and re-verifies the
published bytes. `build-package.ps1 -CheckLibMpvSources` (run by CI and
`npm run verify:full`) fails in seconds when the mirror URL no longer resolves.

The installer includes the verbatim license text as `LIBMPV-LICENSE.LGPL`.
mpv's copyright notices and the same LGPL text are also available in the exact
source tree:

- `https://github.com/mpv-player/mpv/blob/ec8b33a694830f50e9eb77e98de522963db94eb4/Copyright`
- `https://github.com/mpv-player/mpv/blob/ec8b33a694830f50e9eb77e98de522963db94eb4/LICENSE.LGPL`

The exact archive contains the mpv C headers, the MinGW import library
`libmpv.dll.a`, and one runtime binary, `libmpv-2.dll`. It does **not** contain
`mpv.def`, an MSVC `mpv.lib`, or separate FFmpeg/libass/libplacebo codec,
subtitle, or rendering DLLs. The Triboon package script derives `mpv.def` from
the locked DLL exports and generates `mpv.lib` with the installed MSVC tools;
neither generated link file is distributed. The single upstream DLL contains
the enabled LGPL-build components. Use the pinned builder workflow/run and its
package-version/source summary for those exact component revisions.

`dumpbin /dependents` shows that this DLL imports standard Windows system
libraries and `vulkan-1.dll`. The installer intentionally does not copy a
Vulkan loader. A current x64 graphics driver/Vulkan Runtime must provide
`C:\Windows\System32\vulkan-1.dll`, even though Triboon requests mpv's D3D11
renderer. Missing that loader prevents Windows from loading `libmpv-2.dll`.

## Reproduce or modify the runtime

For the closest reproduction of the distributed DLL:

1. Check out `zhongfly/mpv-winbuild` at
   `1379aa1e4041613cf63c2b98a0bb4faddce84128`.
2. Open `.github/workflows/mpv.yml` and run its `Build MPV` route with the same
   inputs recorded by run `52290477084`: Clang compiler, `64` target, LGPL
   enabled, no additional mpv pull-request patches, and mpv commit
   `ec8b33a694830f50e9eb77e98de522963db94eb4`.
3. That workflow checks out the pinned Windows build toolchain repository,
   builds the dependency graph and mpv, and emits the
   `mpv-dev-lgpl-x86_64-*` archive containing the headers, MinGW import
   library, and `libmpv-2.dll` described above.
4. Verify the resulting dependency/source revision table in the workflow job
   summary. A byte-identical archive is not guaranteed across a newer compiler,
   operating-system image, or dependency mirror; corresponding behavior and
   source are the reproducibility target.

Alternatively, mpv's supported Meson route begins from the exact mpv commit and
uses `meson setup build -Dlibmpv=true`, `meson compile -C build`, and
`meson install -C build` after providing compatible FFmpeg, libplacebo, libass,
and other enabled dependencies. See mpv's `README.md` and `meson_options.txt` at
the exact commit for the authoritative options.

## Use a replacement DLL

Stop Triboon, back up the installed `libmpv-2.dll`, place an ABI-compatible x64
replacement at the same path, and restart the application. Triboon performs no
signature or checksum enforcement on the installed replacement. Keep the
replacement's own notices, ensure its codec/profile support matches the media
you intend to play, and install every runtime DLL that replacement imports.
Reinstalling or upgrading Triboon restores the DLL shipped by that release.
