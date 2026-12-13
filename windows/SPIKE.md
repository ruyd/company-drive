# Windows client spike (13 Dec 2026): C# and Rust; Rust chosen

Question: can a plain exe (no MSIX, unsigned, no .NET installed) put a drive in File Explorer and serve files on demand?

**Yes (C#, Native AOT).** Windows 11 ARM64 in UTM:
- `StorageProviderSyncRootManager.Register` works from an unpackaged exe: "SodaPop Drive (spike)" shows in
  Explorer's navigation pane with a cloud icon, next to OneDrive.
- Cloud Files API (`cldapi.dll`, not `cfapi.dll`): connect, placeholders (recall-on-access), fetch callback;
  opening Welcome.txt (70 B) and Notes.txt (9000 B) hydrated them; Explorer shows the green synced status.
- `DriveSpike.exe` is a 4.5 MB native ARM64 exe; nothing to install. Built in the VM with the .NET 10 SDK and
  the VS 2022 C++ build tools (Native AOT can't cross-compile from macOS).
- `CF_CALLBACK_INFO.NormalizedPath` is NULL unless connecting with CF_CONNECT_FLAG_REQUIRE_FULL_FILE_PATH: identify
  files by the FileIdentity given to each placeholder.
- The process must run in the user's session (the UTM guest agent runs as SYSTEM): started via a scheduled task
  with an Interactive principal for testing.

Language notes (decision 13 Dec: **Rust**): Rust's `windows` crate (Microsoft) projects both cldapi and WinRT, so registration is as short as
in C#, and it cross-compiles from the Mac (cargo-xwin). Go calls cldapi fine but needs hand-written WinRT COM for
the registration.

## Rust spike (same day)

`windows/spike-rs/` with the `cloud-filter` crate (0.1.0, MIT) on Microsoft's `windows` crate (0.62):
- Worked on the first build: registered "SodaPop Drive (rust spike)" (in Explorer's pane, next to the C# one),
  placeholders, on-demand fetch of both files, green synced status in Explorer.
- `drive-spike.exe` is **274 KB** (release, LTO, opt-level z, stripped) vs 4.5 MB for C# Native AOT.
- About 110 lines vs about 230 in C#: no hand-written struct layouts; the crate passes the placeholder's identity
  as `request.file_blob()` and the range as `info.required_file_range()`.
- Caveat: the crate calls itself "experimental ... not production-ready" and documents two Windows bugs it works
  around (batch placeholder creation can corrupt metadata, so it creates one at a time).
- Built in the VM so far (32 s). Cross-building from the Mac needs Microsoft's CRT/SDK libraries via cargo-xwin,
  which asks to accept Microsoft's licence for them.
- **Built on the Mac** (13 Dec, Ruy accepted Microsoft's licence for cargo-xwin's CRT/SDK download):
  `XWIN_ACCEPT_LICENSE=1 cargo xwin build --release --target aarch64-pc-windows-msvc` in 14 s, 274 KB; the Mac-built
  exe registered, created placeholders and served both files in the VM like the VM-built one. x64 builds too.
