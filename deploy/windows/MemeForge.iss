#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif
#ifndef PayloadDir
  #define PayloadDir "payload"
#endif
#ifndef ReleaseDir
  #define ReleaseDir "output"
#endif

[Setup]
AppId={{BC78B750-15AB-4C7A-9F64-C4B2FF166483}
AppName=Meme Forge
AppVersion={#AppVersion}
AppPublisher=Meme Forge
AppPublisherURL=https://github.com/CyrilPeng/MemeForge
DefaultDirName={localappdata}\Programs\Meme Forge
DefaultGroupName=Meme Forge
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
AppMutex=Local\MemeForgeLauncher
UninstallDisplayIcon={app}\MemeForge.exe
OutputDir={#ReleaseDir}
OutputBaseFilename=MemeForge-{#AppVersion}-windows-x64-setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Meme Forge"; Filename: "{app}\MemeForge.exe"

[Run]
Filename: "{app}\MemeForge.exe"; Description: "Open Meme Forge"; Flags: postinstall nowait skipifsilent
