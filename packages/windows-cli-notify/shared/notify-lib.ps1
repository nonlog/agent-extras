Set-StrictMode -Version Latest

function Read-AgentNotifyStdinUtf8 {
    $stream = [Console]::OpenStandardInput()
    $reader = [System.IO.StreamReader]::new(
        $stream,
        [System.Text.UTF8Encoding]::new($false),
        $true,
        4096,
        $true
    )
    try {
        return $reader.ReadToEnd()
    } finally {
        $reader.Dispose()
    }
}

function Get-AgentQuestionSummary {
    param([AllowNull()] $Questions)

    $items = @($Questions)
    if ($items.Count -eq 0 -or $null -eq $items[0]) { return '' }

    $question = [string]$items[0].question
    if ([string]::IsNullOrWhiteSpace($question)) { return '' }
    $question = $question.Trim()

    if ($items.Count -gt 1) {
        $remaining = $items.Count - 1
        $noun = if ($remaining -eq 1) { 'question' } else { 'questions' }
        return "$question`n+$remaining more $noun"
    }
    return $question
}

function Get-AgentNotifyConfig {
    param([string]$ConfigPath)

    $defaults = [ordered]@{
        appId = 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App'
        maxMessageChars = 420
        maxCwdChars = 140
        suppressWhenWindowsTerminalForeground = $false
        onlyInWindowsTerminal = $false
        suppressInTerminals = @('tern', 'rex')
        stripMarkdown = $true
        showWorkingDirectory = $true
        logFailures = $true
    }

    if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
        $ConfigPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'notify-config.json'
    }

    if (Test-Path -LiteralPath $ConfigPath -PathType Leaf) {
        try {
            $custom = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
            foreach ($property in $custom.PSObject.Properties) {
                $defaults[$property.Name] = $property.Value
            }
        } catch {
            # Invalid optional config must never break a CLI completion hook.
        }
    }

    return [pscustomobject]$defaults
}

function Write-AgentNotifyLog {
    param(
        [Parameter(Mandatory)] [string]$Message,
        [bool]$Enabled = $true
    )

    if (-not $Enabled) { return }
    try {
        $local = [Environment]::GetFolderPath('LocalApplicationData')
        if ([string]::IsNullOrWhiteSpace($local)) { return }
        $dir = Join-Path $local 'AgentHooks'
        $null = New-Item -ItemType Directory -Path $dir -Force
        $line = '{0:o} {1}' -f [DateTimeOffset]::Now, $Message
        Add-Content -LiteralPath (Join-Path $dir 'windows-notify.log') -Value $line -Encoding utf8
    } catch {
        # Logging is best effort only.
    }
}

function Get-AgentNotifyForegroundProcessName {
    try {
        if (-not ('AgentHooksForegroundWindow' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AgentHooksForegroundWindow {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
'@
        }
        $handle = [AgentHooksForegroundWindow]::GetForegroundWindow()
        if ($handle -eq [IntPtr]::Zero) { return '' }
        [uint32]$foregroundPid = 0
        $null = [AgentHooksForegroundWindow]::GetWindowThreadProcessId($handle, [ref]$foregroundPid)
        if ($foregroundPid -eq 0) { return '' }
        return (Get-Process -Id $foregroundPid -ErrorAction Stop).ProcessName
    } catch {
        return ''
    }
}

function Test-AgentNotifyInWindowsTerminal {
    if ([string]::IsNullOrWhiteSpace($env:WT_SESSION)) { return $false }
    if (-not [string]::IsNullOrWhiteSpace($env:TERM_PROGRAM)) { return $false }
    foreach ($otherVar in @('REX_SESSION', 'REX_PANE', 'TERN_SESSION', 'TERN_PANE', 'TERN_PANE_SOCKET', 'TERN_PANE_ID', 'HERDR_SESSION', 'WEZTERM_EXECUTABLE', 'ALACRITTY_SOCKET', 'KITTY_WINDOW_ID', 'ConEmuPID')) {
        $val = [Environment]::GetEnvironmentVariable($otherVar)
        if (-not [string]::IsNullOrWhiteSpace($val)) { return $false }
    }
    return $true
}

function Get-AgentNotifyAncestorProcessNames {
    try {
        if (-not ('AgentHooksProcessTree' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class AgentHooksProcessTree {
    private const uint TH32CS_SNAPPROCESS = 0x00000002;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32 {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32First(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

    [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32Next(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    public static string[] GetAncestors(uint startPid) {
        var parents = new Dictionary<uint, uint>();
        var names = new Dictionary<uint, string>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == INVALID_HANDLE_VALUE) return new string[0];
        try {
            var entry = new PROCESSENTRY32();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            if (Process32First(snap, ref entry)) {
                do {
                    parents[entry.th32ProcessID] = entry.th32ParentProcessID;
                    names[entry.th32ProcessID] = entry.szExeFile ?? "";
                } while (Process32Next(snap, ref entry));
            }
        } finally {
            CloseHandle(snap);
        }

        var result = new List<string>();
        var visited = new HashSet<uint>();
        uint cur = startPid;
        for (int depth = 0; depth < 32; depth++) {
            uint parent;
            if (!parents.TryGetValue(cur, out parent) || parent == 0 || !visited.Add(parent)) break;
            string exe;
            if (names.TryGetValue(parent, out exe) && !string.IsNullOrEmpty(exe)) {
                if (exe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) {
                    exe = exe.Substring(0, exe.Length - 4);
                }
                result.Add(exe.ToLowerInvariant());
            }
            cur = parent;
        }
        return result.ToArray();
    }
}
'@
        }
        return @([AgentHooksProcessTree]::GetAncestors([uint32]$PID))
    } catch {
        return @()
    }
}

function Get-AgentNotifySuppressedTerminal {
    param([AllowNull()] $SuppressTerminals)

    $targets = @($SuppressTerminals | ForEach-Object { [string]$_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | ForEach-Object { $_.Trim().ToLowerInvariant() })
    if ($targets.Count -eq 0) { return '' }

    $termProgram = if ($null -ne $env:TERM_PROGRAM) { $env:TERM_PROGRAM.Trim().ToLowerInvariant() } else { '' }
    foreach ($t in $targets) {
        if ($termProgram -eq $t) { return $t }
        if ($t -eq 'tern') {
            foreach ($v in @('TERN_PANE', 'TERN_PANE_SOCKET', 'TERN_SESSION', 'TERN_PANE_ID')) {
                if (-not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($v))) { return 'tern' }
            }
        } elseif ($t -eq 'rex') {
            foreach ($v in @('REX_SESSION', 'REX_PANE', 'REX_PANE_ID', 'REX_SOCKET', 'REX_SERVER')) {
                if (-not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($v))) { return 'rex' }
            }
        } elseif ($t -eq 'herdr') {
            foreach ($v in @('HERDR_SESSION', 'HERDR_PANE_ID')) {
                if (-not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($v))) { return 'herdr' }
            }
        }
    }

    $ancestors = Get-AgentNotifyAncestorProcessNames
    foreach ($t in $targets) {
        $procNames = if ($t -eq 'rex') { @('rex', 'rexapp') } elseif ($t -eq 'herdr') { @('herdr', 'herdr-app') } else { @($t) }
        foreach ($p in $procNames) {
            if ($ancestors -contains $p) { return $t }
        }
    }
    return ''
}

function Remove-AgentNotifyMarkdown {
    param([AllowNull()] [string]$Text)

    if ([string]::IsNullOrWhiteSpace($Text)) { return '' }
    $s = $Text -replace "`r`n", "`n" -replace "`r", "`n"
    # Fenced code blocks: drop fence lines, keep inner content
    $s = [regex]::Replace($s, '(?m)^[ \t]*```[^\n]*\n?', '')
    # Images ![alt](url) -> alt, Links [label](url) -> label
    $s = [regex]::Replace($s, '!\[([^\]]*)\]\([^)\r\n]+\)', '$1')
    $s = [regex]::Replace($s, '\[([^\]]+)\]\([^)\r\n]+\)', '$1')
    # Inline code `code` -> code
    $s = [regex]::Replace($s, '`([^`\r\n]+)`', '$1')
    # Bold + italic ***text*** -> text
    $s = [regex]::Replace($s, '\*\*\*([^\*\r\n]+?)\*\*\*', '$1')
    # Bold **text** and __text__ -> text
    $s = [regex]::Replace($s, '\*\*([^\*\r\n]+?)\*\*', '$1')
    $s = [regex]::Replace($s, '(?<!\w)__([^_\r\n]+?)__(?!\w)', '$1')
    # Italic *text* and _text_ -> text (preserving snake_case identifiers)
    $s = [regex]::Replace($s, '(?<!\*)\*([^\*\r\n]+?)\*(?!\*)', '$1')
    $s = [regex]::Replace($s, '(?<!\w)_([^_\r\n]+?)_(?!\w)', '$1')
    # Strikethrough ~~text~~ -> text
    $s = [regex]::Replace($s, '~~([^~\r\n]+?)~~', '$1')
    # ATX headings and blockquote markers at line start
    $s = [regex]::Replace($s, '(?m)^[ \t]*#{1,6}[ \t]+', '')
    $s = [regex]::Replace($s, '(?m)^[ \t]*>[ \t]?', '')
    return $s
}

function Limit-AgentNotifyText {
    param(
        [AllowNull()] [string]$Text,
        [int]$MaxChars
    )

    if ([string]::IsNullOrWhiteSpace($Text)) { return '' }
    $normalized = $Text -replace "`r`n", "`n" -replace "`r", "`n"
    $normalized = ($normalized -split "`n" | ForEach-Object { $_.TrimEnd() }) -join "`n"
    $normalized = $normalized.Trim()
    if ($MaxChars -gt 0 -and $normalized.Length -gt $MaxChars) {
        if ($MaxChars -le 1) { return $normalized.Substring(0, $MaxChars) }
        return $normalized.Substring(0, $MaxChars - 1).TrimEnd() + [char]0x2026
    }
    return $normalized
}

function Write-AgentNotifyTestSnapshot {
    param([Parameter(Mandatory)]$Snapshot)
    $target = $env:AI_CLI_NOTIFY_TEST_OUTPUT
    if ([string]::IsNullOrWhiteSpace($target)) { return }
    try {
        $parent = Split-Path -Parent $target
        if (-not [string]::IsNullOrWhiteSpace($parent)) {
            $null = New-Item -ItemType Directory -Path $parent -Force
        }
        $Snapshot | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $target -Encoding utf8
    } catch {
        # Tests should fail on missing/incorrect output, not hook execution.
    }
}

function Send-AgentNotification {
    param(
        [Parameter(Mandatory)]$Payload,
        [string]$ConfigPath
    )

    $config = Get-AgentNotifyConfig -ConfigPath $ConfigPath
    try {
        $source = Limit-AgentNotifyText -Text ([string]$Payload.source) -MaxChars 80
        if ([string]::IsNullOrWhiteSpace($source)) { $source = 'AI CLI' }
        $eventName = Limit-AgentNotifyText -Text ([string]$Payload.event) -MaxChars 40
        if ([string]::IsNullOrWhiteSpace($eventName)) { $eventName = 'complete' }
        $title = Limit-AgentNotifyText -Text ([string]$Payload.title) -MaxChars 120
        if ([string]::IsNullOrWhiteSpace($title)) {
            $suffix = if ($eventName -eq 'failed') { 'failed' } else { 'completed' }
            $title = "$source $suffix"
        }
        $rawMessage = [string]$Payload.message
        if ([bool]$config.stripMarkdown) {
            $rawMessage = Remove-AgentNotifyMarkdown -Text $rawMessage
        }
        $message = Limit-AgentNotifyText -Text $rawMessage -MaxChars ([int]$config.maxMessageChars)
        if ([string]::IsNullOrWhiteSpace($message)) { return $false }
        $cwd = Limit-AgentNotifyText -Text ([string]$Payload.cwd) -MaxChars ([int]$config.maxCwdChars)

        $force = $false
        if ($null -ne $Payload.PSObject.Properties['force']) { $force = [bool]$Payload.force }
        if ($env:AI_CLI_NOTIFY_FORCE -eq '1') { $force = $true }

        $inWindowsTerminal = Test-AgentNotifyInWindowsTerminal
        $suppressedTerminal = Get-AgentNotifySuppressedTerminal -SuppressTerminals $config.suppressInTerminals
        $suppressedByTerminal = (-not $force) -and ((-not [string]::IsNullOrWhiteSpace($suppressedTerminal)) -or ([bool]$config.onlyInWindowsTerminal -and (-not $inWindowsTerminal)))

        if ($suppressedByTerminal -and $env:AI_CLI_NOTIFY_DRY_RUN -ne '1') {
            return $true
        }

        $foreground = if ($suppressedByTerminal) { '' } else { Get-AgentNotifyForegroundProcessName }
        $suppressedByForeground = (-not $force) -and [bool]$config.suppressWhenWindowsTerminalForeground -and ($foreground -in @('WindowsTerminal', 'wt'))
        $suppressed = $suppressedByTerminal -or $suppressedByForeground

        $snapshot = [pscustomobject]@{
            source = $source
            event = $eventName
            title = $title
            message = $message
            cwd = $cwd
            inWindowsTerminal = $inWindowsTerminal
            suppressedTerminal = $suppressedTerminal
            foregroundProcess = $foreground
            suppressed = $suppressed
        }

        if ($env:AI_CLI_NOTIFY_DRY_RUN -eq '1') {
            Write-AgentNotifyTestSnapshot -Snapshot $snapshot
            return $true
        }
        if ($suppressed) { return $true }

        $escape = { param([string]$Value) [Security.SecurityElement]::Escape($Value) }
        $titleXml = & $escape $title
        $messageXml = & $escape $message
        $cwdXml = & $escape $cwd
        $parts = @("<text>$titleXml</text>", "<text>$messageXml</text>")
        if ([bool]$config.showWorkingDirectory -and -not [string]::IsNullOrWhiteSpace($cwdXml)) {
            $parts += "<text placement=`"attribution`">$cwdXml</text>"
        }
        $toastXml = '<toast><visual><binding template="ToastGeneric">' + ($parts -join '') + '</binding></visual></toast>'

        $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
        $null = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
        $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
        $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
        $xml.LoadXml($toastXml)
        $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
        $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier([string]$config.appId)
        $notifier.Show($toast)
        return $true
    } catch {
        Write-AgentNotifyLog -Message ("notification failed: " + $_.Exception.Message) -Enabled ([bool]$config.logFailures)
        return $false
    }
}
