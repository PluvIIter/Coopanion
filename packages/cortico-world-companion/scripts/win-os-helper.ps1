# Persistent Windows OS sensor helper for cortico-world-os-sensors.
# Emits one UTF-8 JSON line every ~2s containing SMTC media state and Core Audio endpoint info.
# Exits immediately when stdin closes (parent Node process exit).

param(
  [int]$IntervalMs = 2000,
  [int]$EnableMedia = 1,
  [int]$EnableAudio = 1
)

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace CooOsHelper {
  public static class ParentWatch {
    public static void Start() {
      var t = new Thread(() => {
        try {
          using (var reader = new StreamReader(Console.OpenStandardInput())) {
            while (reader.ReadLine() != null) { }
          }
        } catch { }
        Environment.Exit(0);
      });
      t.IsBackground = true;
      t.Start();
    }
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PropertyKey {
    public Guid fmtid;
    public uint pid;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PropVariant {
    public ushort vt;
    public ushort r1, r2, r3;
    public IntPtr p;
    public IntPtr p2;
  }

  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
  }

  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    int OpenPropertyStore(int stgmAccess, out IPropertyStore ppProperties);
    int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
    int GetState(out int pdwState);
  }

  [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr pNotify);
    int UnregisterControlChangeNotify(IntPtr pNotify);
    int GetChannelCount(out uint pnChannelCount);
    int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
    int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
    int GetMasterVolumeLevel(out float pfLevelDB);
    int GetMasterVolumeLevelScalar(out float pfLevel);
    int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
    int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
    int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
    int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
  }

  [Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore {
    int GetCount(out uint cProps);
    int GetAt(uint iProp, out PropertyKey pkey);
    int GetValue(ref PropertyKey key, out PropVariant pv);
  }

  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  class MMDeviceEnumeratorCom { }

  public sealed class AudioSnapshot {
    public int volumePct;
    public bool muted;
    public string deviceName;
  }

  public static class CoreAudio {
    [DllImport("ole32.dll")]
    private static extern int PropVariantClear(ref PropVariant pvar);

    public static AudioSnapshot Read() {
      IMMDeviceEnumerator enumerator = null;
      IMMDevice device = null;
      IPropertyStore store = null;
      IAudioEndpointVolume vol = null;
      try {
        enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
        if (enumerator.GetDefaultAudioEndpoint(0, 1, out device) != 0 || device == null) return null;
        var iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
        object obj;
        if (device.Activate(ref iid, 1, IntPtr.Zero, out obj) != 0 || obj == null) return null;
        vol = (IAudioEndpointVolume)obj;
        float scalar = 0f;
        bool muted = false;
        vol.GetMasterVolumeLevelScalar(out scalar);
        vol.GetMute(out muted);
        string name = null;
        if (device.OpenPropertyStore(0, out store) == 0 && store != null) {
          var key = new PropertyKey { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };
          PropVariant pv;
          if (store.GetValue(ref key, out pv) == 0) {
            if (pv.vt == 31 && pv.p != IntPtr.Zero) {
              name = Marshal.PtrToStringUni(pv.p);
            }
            PropVariantClear(ref pv);
          }
        }
        int pct = (int)Math.Round(Math.Max(0f, Math.Min(1f, scalar)) * 100f);
        return new AudioSnapshot { volumePct = pct, muted = muted, deviceName = name };
      } catch {
        return null;
      } finally {
        if (vol != null) Marshal.ReleaseComObject(vol);
        if (store != null) Marshal.ReleaseComObject(store);
        if (device != null) Marshal.ReleaseComObject(device);
        if (enumerator != null) Marshal.ReleaseComObject(enumerator);
      }
    }
  }
}
'@

[CooOsHelper.ParentWatch]::Start()

$smtcReady = $false
$asTaskGeneric = $null
if ($EnableMedia -ne 0) {
  try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
    [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
    [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
    $smtcReady = $true
  } catch {
    $smtcReady = $false
  }
}

function Await-WinRT($op, $resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $task.Wait(1500) | Out-Null
  if ($task.Status -eq 'RanToCompletion') { return $task.Result }
  return $null
}

function Is-IgnoredMediaSession($title, $appId) {
  if ($title -and ([string]$title).Trim().ToLowerInvariant() -eq 'tts streaming audio player') {
    return $true
  }
  if ($appId -and ([string]$appId).ToLowerInvariant().Contains('ai.pal.coopanion')) {
    return $true
  }
  return $false
}

function Read-MediaSession($session) {
  if ($null -eq $session) { return $null }
  try {
    $appId = if ($session.SourceAppUserModelId) { [string]$session.SourceAppUserModelId } else { '' }
    if (Is-IgnoredMediaSession '' $appId) { return $null }
    $pb = $session.GetPlaybackInfo()
    $status = if ($null -ne $pb) { [string]$pb.PlaybackStatus } else { 'Unknown' }
    $props = Await-WinRT ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
    if ($null -eq $props -or (-not $props.Title -and -not $props.Artist)) { return $null }
    if (Is-IgnoredMediaSession $props.Title $appId) { return $null }
    return @{
      title = if ($props.Title) { [string]$props.Title } else { '' }
      artist = if ($props.Artist) { [string]$props.Artist } else { '' }
      album = if ($props.AlbumTitle) { [string]$props.AlbumTitle } else { '' }
      appId = $appId
      status = $status
    }
  } catch {
    return $null
  }
}

$mgr = $null
$sleepMs = [Math]::Max(500, [Math]::Min(10000, $IntervalMs))

while ($true) {
  $mediaObj = $null
  if ($smtcReady) {
    try {
      if ($null -eq $mgr) {
        $mgr = Await-WinRT ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
      }
      if ($null -ne $mgr) {
        $candidates = New-Object System.Collections.Generic.List[object]
        $cur = $mgr.GetCurrentSession()
        if ($null -ne $cur) { $candidates.Add($cur) }
        $all = $mgr.GetSessions()
        if ($null -ne $all) {
          foreach ($s in $all) {
            if ($null -ne $s) {
              $dup = $false
              foreach ($existing in $candidates) {
                if ([object]::ReferenceEquals($existing, $s)) { $dup = $true; break }
              }
              if (-not $dup) { $candidates.Add($s) }
            }
          }
        }
        $fallbackMedia = $null
        foreach ($cand in $candidates) {
          $entry = Read-MediaSession $cand
          if ($null -eq $entry) { continue }
          if ($entry.status -eq 'Playing') {
            $mediaObj = $entry
            break
          }
          if ($null -eq $fallbackMedia) {
            $fallbackMedia = $entry
          }
        }
        if ($null -eq $mediaObj) {
          $mediaObj = $fallbackMedia
        }
      }
    } catch {
      $mgr = $null
    }
  }

  $audioObj = $null
  if ($EnableAudio -ne 0) {
    try {
      $snap = [CooOsHelper.CoreAudio]::Read()
      if ($null -ne $snap) {
        $audioObj = @{
          volumePct = $snap.volumePct
          muted = $snap.muted
          deviceName = if ($snap.deviceName) { $snap.deviceName } else { '' }
        }
      }
    } catch { }
  }

  $payload = @{
    media = $mediaObj
    audio = $audioObj
  } | ConvertTo-Json -Compress -Depth 4
  [Console]::Out.WriteLine($payload)
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds $sleepMs
}
