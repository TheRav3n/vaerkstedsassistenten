[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$pressed = $false
$sw = [Diagnostics.Stopwatch]::StartNew()
$last = -1

while ($sw.Elapsed.TotalSeconds -lt 5) {
    $rem = [Math]::Ceiling(5 - $sw.Elapsed.TotalSeconds)
    if ($rem -ne $last) {
        Write-Host ("`r  Næste dag om {0} sek...  (tryk Enter for dagens liste)" -f $rem) -NoNewline
        $last = $rem
    }
    if ([Console]::KeyAvailable) {
        $key = [Console]::ReadKey($true)
        if ($key.Key -eq 'Enter') { $pressed = $true; break }
    }
    Start-Sleep -Milliseconds 50
}

if ($pressed) {
    Write-Host "`r  Enter trykket - henter dagens liste...                    "
    exit 0
} else {
    Write-Host "`r  Henter næste dag...                                        "
    exit 1
}
