# Odyssey FSR

Experimental FSR 4.1.2 support for the Windows DX11 version of Assassin’s Creed Odyssey. The staging script combines Thrayant’s game-specific ReShade add-on with OptiScaler’s DX12 upscaling backend.

## Status

A headless test on a Radeon RX 9070 XT redirected a local NGX load to OptiScaler, exchanged textures between DX11 and DX12, and read a 960×540 result from a synthetic 640×360 input. The log listed FSR 4.1.2 at the selected FidelityFX provider index. A separate headless check confirmed that the staged OptiScaler proxy loaded ReShade with its add-on API. At 60% scale, Odyssey supplies 1416x800 color and depth to a 1536x864 TAA target. The original add-on rejects this size mismatch after its first dispatch. The compatibility patch accepts the smaller inputs after the composite pass identifies the destination and uses the existing full-resolution delivery path. A native fixture verified those branches. A stand-alone RX 9070 XT probe upscaled 1416x800 to 2560x1440 with FSR 4.1.2. In-game frame delivery still needs verification.

## Build the staging folder

Use Windows x64 with PowerShell 7.2 or later and an up-to-date Radeon driver. Get these two inputs separately:

- [Thrayant’s Odyssey DLSS add-on, version 1.0.1.1](https://www.nexusmods.com/assassinscreedodyssey/mods/466). Use the complete archive or its extracted folder.
- [OptiScaler v0.9.5](https://github.com/optiscaler/OptiScaler/releases/tag/v0.9.5). Use the complete Windows archive or its extracted folder. Windows `tar.exe` is used for the `.7z` release.

From the project directory:

```powershell
./New-OdysseyFsrStage.ps1 -DlssInput 'C:\path\to\odyssey-dlss.zip' -OptiScalerInput 'C:\path\to\OptiScaler-0.9.5.7z'
./Test-OdysseyFsrBackend.ps1 -Stage ./stage
```

Staging creates a new directory, with `./stage` as the default. Use `-Output` to create a second copy. The test is optional and writes `OptiScaler.log` in the stage. It starts a headless process that uses synthetic Direct3D textures.

## Diagnose capture stops

Node.js can build a diagnostic copy of the original ODY-006 add-on. The trace records cumulative rejection counts for mode, D3D11 context, input bindings, resource types, dimensions, device, snapshot and duplicate-capture checks.

```powershell
node ./Trace-OdysseyAddon.mjs ./stage/ACOdyssey-DLSS.addon64 ./ACOdyssey-DLSS.trace.addon64
```

Use the generated file as `ACOdyssey-DLSS.addon64` and set `LogLevel=2` under `[Debug]` in `ACOdyssey-DLSS.ini`. Look for `capture probe (cumulative)` in the add-on log after a gameplay run. This build retains the original capture behavior.

To sample the color, depth, and TAA target dimensions, append `--dimensions` to the trace command and look for `capture size sample` in the log.

## Build the capture compatibility patch

Use the original ODY-006 add-on from version 1.0.1.1 and Node.js. The patcher checks the original add-on’s SHA-256 and writes a separate file.

```powershell
node ./Patch-OdysseyAddon.mjs ./stage/ACOdyssey-DLSS.addon64 ./ACOdyssey-DLSS.fixed.addon64
```

Use this generated file as `ACOdyssey-DLSS.addon64` in the game directory. Keep the original in the stage directory or in a separate backup.

## Try in Odyssey

1. With Odyssey closed, copy the following staged files alongside `ACOdyssey.exe`. Keep a copy of any existing file before replacing it. Skip any existing file whose hash matches the staged copy.

   - `dxgi.dll`, `ReShade64.dll`, `ReShade.ini`, `ReShadePreset.ini`
   - `ACOdyssey-DLSS.addon64`, `ACOdyssey-DLSS.ini`, `nvngx_dlss.dll`
   - `OptiScaler.ini`, `amd_fidelityfx_dx12.dll`, `amd_fidelityfx_upscaler_dx12.dll`
   - `D3D12_Optiscaler/D3D12Core.dll`

2. Start the game. Keep in-game anti-aliasing enabled and start with **67% Resolution Modifier**. The add-on still calls its input “DLSS” in the Home overlay. OptiScaler receives those calls, with its original NVIDIA backend disabled in the staged INI.
3. Check `OptiScaler.log` for `fsr31_12`, FFX provider `[0]: 4.1.2`, and different render and display dimensions at feature creation. In `ACOdyssey-DLSS.log`, look for `first UPSCALE delivery` at the display resolution. An equal-size feature applies temporal AA at the render resolution. The watermark and the overlay status text are secondary signals.
4. For an initial gameplay pass, check camera motion, HUD clarity, and a real-time cutscene. Try 100% Resolution Modifier separately if you want native-resolution temporal AA.

To undo the setup, remove the files you added and restore any files you replaced from your copies. Keep any AMD DLLs that were already present.

## How it works

Odyssey supplies scene color, depth, decoded motion vectors and jitter through the existing add-on’s DX11 NGX calls. OptiScaler loads ReShade under `ReShade64.dll` and routes NGX evaluation through its `fsr31_12` backend. That is the selector in the pinned v0.9.5 release. The backend shares the frame textures with a DX12 device on the same adapter and returns the reconstructed frame to the DX11 add-on for delivery before the HUD.

The game remains a DX11 application. The staged profile enables AMD’s FSR 4 watermark and logs for first-run verification, and leaves frame generation and Reflex disabled.

- [OptiScaler DX11 upscaler support](https://github.com/optiscaler/OptiScaler#which-apis-and-upscalers-are-supported)
- [OptiScaler’s ReShade chain-loading setup](https://github.com/optiscaler/OptiScaler/wiki/Compatibility-with-other-mods-%28Reshade%2C-SpecialK%29)
- [AMD FSR Upscaling](https://gpuopen.com/amd-fsr-upscaling/)
