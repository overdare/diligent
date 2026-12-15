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
$file = Await-Result ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:VIDEO_PATH)) ([Windows.Storage.StorageFile])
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
$stage = 10
$composition = [Windows.Media.Editing.MediaComposition]::new()
# The projected WinRT vector is a COM object without an automation Add method.
$clipsType = [System.Collections.Generic.ICollection[Windows.Media.Editing.MediaClip]]
$null = $clipsType.GetMethod('Add').Invoke($composition.Clips, [object[]]@($clip))
$props = $clip.GetVideoEncodingProperties()

function Write-Frames($request) {
    $crop = $request.crop
    $size = $request.size
    $rect = [Drawing.Rectangle]::new(0, 0, $size.width, $size.height)
    foreach ($time in $request.timestamps) {
        $when = [TimeSpan]::FromTicks([long]($time * 10000000))
        $script:stage = 11
        $thumbnail = Await-Result ($composition.GetThumbnailAsync($when, $props.Width, $props.Height, 'NearestFrame')) ([Windows.Graphics.Imaging.ImageStream])
        $script:stage = 12
        $stream = [IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($thumbnail)
        $image = [Drawing.Image]::FromStream($stream)
        $bitmap = [Drawing.Bitmap]::new($size.width, $size.height)
        $script:stage = 13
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

function Write-Audio($request) {
    $script:stage = 20
    $inputStream = Await-Result ($file.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType=WindowsRuntime])
    $script:stage = 21
    $outputStream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    $transcoder = [Windows.Media.Transcoding.MediaTranscoder]::new()
    $transcoder.TrimStartTime = [TimeSpan]::FromSeconds($request.audio.start)
    $transcoder.TrimStopTime = [TimeSpan]::FromSeconds($request.audio.end)
    $profile = [Windows.Media.MediaProperties.MediaEncodingProfile]::CreateWav('Low')
    $script:stage = 22
    $prepared = Await-Result ($transcoder.PrepareStreamTranscodeAsync($inputStream, $outputStream, $profile)) ([Windows.Media.Transcoding.PrepareTranscodeResult, Windows.Media.Transcoding, ContentType=WindowsRuntime])
    if (!$prepared.CanTranscode) { throw 'Unsupported audio track' }
    $script:stage = 23
    $task = $progress.MakeGenericMethod([double]).Invoke($null, @($prepared.TranscodeAsync()))
    if (!$task.Wait(30000)) { throw 'Audio transcode timed out' }
    $script:stage = 24
    if ($outputStream.Size -gt 24MB) { throw 'Audio output too large' }
    $outputStream.Seek(0)
    $wav = [IO.MemoryStream]::new()
    $stream = [IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($outputStream)
    try {
        $stream.CopyTo($wav)
        [Console]::WriteLine([Convert]::ToBase64String($wav.GetBuffer(), 0, $wav.Length))
    } finally {
        $stream.Dispose(); $wav.Dispose()
        [IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($inputStream).Dispose()
    }
}

while ($null -ne ($line = [Console]::ReadLine())) {
    $request = ConvertFrom-Json -InputObject $line
    if ($null -eq $request.timestamps -and $null -eq $request.audio) {
        [Console]::WriteLine(($info | ConvertTo-Json -Compress))
    }
    if ($null -ne $request.timestamps) { Write-Frames $request }
    if ($null -ne $request.audio) { Write-Audio $request }
    [Console]::Write([char]30)
    [Console]::Out.Flush()
}
