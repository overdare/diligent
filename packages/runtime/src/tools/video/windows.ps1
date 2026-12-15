# Windows PowerShell projects the system WinRT media APIs. Never evaluate request data as code.
$ErrorActionPreference = 'Stop'
$stage = 1
trap {
    [Console]::Error.WriteLine("Windows media stage $stage failed at line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)")
    exit $stage
}
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
$null = [Windows.Media.Editing.MediaClip, Windows.Media.Editing, ContentType=WindowsRuntime]
$null = [Windows.Media.Editing.MediaComposition, Windows.Media.Editing, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.ImageStream, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Transcoding.MediaTranscoder, Windows.Media.Transcoding, ContentType=WindowsRuntime]
$null = [Windows.Media.MediaProperties.MediaEncodingProfile, Windows.Media.MediaProperties, ContentType=WindowsRuntime]

$methods = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1
}
$operation = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }
$progress = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncActionWithProgress`1' }
function Await-Result($action, [Type]$type) {
    $task = $operation.MakeGenericMethod($type).Invoke($null, @($action))
    if (!$task.Wait(15000)) { throw 'Media operation timed out' }
    return $task.GetAwaiter().GetResult()
}

$stage = 2
$request = ConvertFrom-Json -InputObject $env:VIDEO_REQUEST
$file = Await-Result ([Windows.Storage.StorageFile]::GetFileFromPathAsync($request.path)) ([Windows.Storage.StorageFile])
if ($null -eq $request.timestamps -and $null -eq $request.audio) {
    $stage = 3
    $profile = Await-Result ([Windows.Media.MediaProperties.MediaEncodingProfile]::CreateFromFileAsync($file)) ([Windows.Media.MediaProperties.MediaEncodingProfile])
    $clip = Await-Result ([Windows.Media.Editing.MediaClip]::CreateFromFileAsync($file)) ([Windows.Media.Editing.MediaClip])
    $rate = $profile.Video.FrameRate
    $info = @{
        width = $profile.Video.Width; height = $profile.Video.Height
        duration_seconds = $clip.OriginalDuration.TotalSeconds
        source_fps = $rate.Numerator / $rate.Denominator
        has_audio = $null -ne $profile.Audio
    }
    [Console]::WriteLine(($info | ConvertTo-Json -Compress))
    exit 0
}

if ($null -ne $request.timestamps) {
    $stage = 10
    $clip = Await-Result ([Windows.Media.Editing.MediaClip]::CreateFromFileAsync($file)) ([Windows.Media.Editing.MediaClip])
    $composition = [Windows.Media.Editing.MediaComposition]::new()
    # The projected WinRT vector is a COM object without an automation Add method.
    $clipsType = [System.Collections.Generic.ICollection[Windows.Media.Editing.MediaClip]]
    $null = $clipsType.GetMethod('Add').Invoke($composition.Clips, [object[]]@($clip))
    $props = $clip.GetVideoEncodingProperties()
    $crop = $request.crop
    $size = $request.size
    $rect = [Drawing.Rectangle]::new(0, 0, $size.width, $size.height)
    foreach ($time in $request.timestamps) {
        $when = [TimeSpan]::FromTicks([long]($time * 10000000))
        $stage = 11
        $thumbnail = Await-Result ($composition.GetThumbnailAsync($when, $props.Width, $props.Height, 'NearestFrame')) ([Windows.Graphics.Imaging.ImageStream])
        $stage = 12
        $stream = [IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($thumbnail)
        $image = [Drawing.Image]::FromStream($stream)
        $bitmap = [Drawing.Bitmap]::new($size.width, $size.height)
        $stage = 13
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        $png = [IO.MemoryStream]::new()
        try {
            $graphics.DrawImage($image, $rect, [int]$crop.x, [int]$crop.y, [int]$crop.width, [int]$crop.height, [Drawing.GraphicsUnit]::Pixel)
            $bitmap.Save($png, [Drawing.Imaging.ImageFormat]::Png)
            [Console]::WriteLine([Convert]::ToBase64String($png.GetBuffer(), 0, $png.Length))
        } finally {
            $png.Dispose(); $graphics.Dispose(); $bitmap.Dispose(); $image.Dispose(); $stream.Dispose()
        }
    }
}

if ($null -ne $request.audio) {
    $stage = 20
    $inputStream = Await-Result ($file.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType=WindowsRuntime])
    $stage = 21
    $outputStream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    $transcoder = [Windows.Media.Transcoding.MediaTranscoder]::new()
    $transcoder.TrimStartTime = [TimeSpan]::FromSeconds($request.audio.start)
    $transcoder.TrimStopTime = [TimeSpan]::FromSeconds($request.audio.end)
    $profile = [Windows.Media.MediaProperties.MediaEncodingProfile]::CreateWav('Low')
    $stage = 22
    $prepared = Await-Result ($transcoder.PrepareStreamTranscodeAsync($inputStream, $outputStream, $profile)) ([Windows.Media.Transcoding.PrepareTranscodeResult, Windows.Media.Transcoding, ContentType=WindowsRuntime])
    if (!$prepared.CanTranscode) { throw 'Unsupported audio track' }
    $stage = 23
    $task = $progress.MakeGenericMethod([double]).Invoke($null, @($prepared.TranscodeAsync()))
    if (!$task.Wait(30000)) { throw 'Audio transcode timed out' }
    $stage = 24
    if ($outputStream.Size -gt 24MB) { throw 'Audio output too large' }
    $outputStream.Seek(0)
    $wav = [IO.MemoryStream]::new()
    [IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($outputStream).CopyTo($wav)
    [Console]::WriteLine([Convert]::ToBase64String($wav.GetBuffer(), 0, $wav.Length))
}
