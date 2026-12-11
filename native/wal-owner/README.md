# Windows WAL ownership adapter

This is a qualification component. The monitor does not load it in the current application entry point.

Use the Visual Studio 2022 x64 developer environment. Verify the Node 24.16.0 headers archive and Windows x64 import library against the signed release manifest before building. Compile in a disposable output directory.

```powershell
cl.exe /nologo /std:c++20 /EHsc /LD /I"<verified headers>\include\node" /Fe"wal_owner.node" "<repository>\native\wal-owner\ownership.cc" "<verified import library>\node.lib"
```

For the required combined attestation, source build, test and production build, run:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\native\wal-owner\qualify.ps1 -ArtifactDirectory <isolated-artifacts> -Gpgv <gpgv.exe> -VisualStudio <VS-install-root>
```

The artifact directory must contain the official clear-signed `SHASUMS256.txt.asc`, a `pubring.kbx` containing the pinned release key, and the official archive, headers and import library named `node.zip`, `headers.tgz`, and `node.lib`. The script independently checks signature and hashes, compiles in a disposable output directory and checks that the required suites ran. Also run `npm.cmd run check` with the installed runtime to exercise rejection.

Acquire in the process that owns the SQLite connection. W01 acquires in the disposable persistence child. The adapter reserves `market-monitor.qualification.db` and retains the native directory, lock and database handles until OS process exit. It exposes no release operation. The host waits for confirmed child exit before attempting replacement, and the replacement must acquire the lease itself. A caller must validate the runtime separately and satisfy the disposable local NTFS directory trust requirements in ADR 0010 before calling the adapter.
