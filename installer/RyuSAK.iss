; EmuSAK community-build Windows installer (Inno Setup). EmuSAK used to be called RyuSAK.
; Produces RyuSAK-<AppVersion>-Setup.exe from an electron-forge package output.
;
; The setup file and the program keep the RyuSAK name (RyuSAK-<version>-Setup.exe, RyuSAK.exe): older versions'
; in-app updater looks for exactly those names. Everything people see says EmuSAK.
;
; Compile (CI passes the version and the packaged app dir):
;   ISCC /DAppVersion=1.7.2 installer\RyuSAK.iss
; Optional overrides:
;   /DSourceDir=..\out\EmuSAK-win32-x64   (default shown)
;   /DIconFile=..\src\assets\icon.ico     (default shown)

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\out\EmuSAK-win32-x64"
#endif
#ifndef IconFile
  #define IconFile "..\src\assets\icon.ico"
#endif
#define AppName "EmuSAK"
#define OldAppName "RyuSAK"
#define ExeName "RyuSAK.exe"

[Setup]
; Keep this AppId stable across releases so installs upgrade in place.
AppId={{8D8C951E-9BC6-4C2E-9B4D-963EE45C1700}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=EmuSAK Community Build
; New installs go to an EmuSAK folder; updates stay in the folder the app is already in.
DefaultDirName={localappdata}\Programs\EmuSAK
DefaultGroupName=EmuSAK
; The Start menu folder used to be called RyuSAK, so the previous one is not reused (its shortcuts are removed below).
UsePreviousGroup=no
DisableProgramGroupPage=yes
OutputDir=..\dist
OutputBaseFilename=RyuSAK-{#AppVersion}-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\{#ExeName}
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
; Only one setup at a time (the in-app updater likewise runs a single update helper per install).
SetupMutex=RyuSAKSetupMutex

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts:"; Flags: unchecked; Check: IsStandardMode

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "portable-marker"; DestDir: "{app}"; DestName: "portable"; Flags: ignoreversion; Check: IsPortableMode

[Dirs]
Name: "{app}\electron_cache"; Check: IsPortableMode

[InstallDelete]
Type: files; Name: "{app}\portable"; Check: IsStandardMode
; Shortcuts from when the app was called RyuSAK; the EmuSAK ones below replace them. Only a standard install made
; shortcuts, so only it removes them. Setup puts shortcuts in the Start menu folder an earlier install used, so the
; old ones are looked for in the new folder too.
Type: files; Name: "{userprograms}\{#OldAppName}\{#OldAppName}.lnk"; Check: IsStandardMode
Type: files; Name: "{userprograms}\{#OldAppName}\Uninstall {#OldAppName}.lnk"; Check: IsStandardMode
Type: dirifempty; Name: "{userprograms}\{#OldAppName}"; Check: IsStandardMode
Type: files; Name: "{group}\{#OldAppName}.lnk"; Check: IsStandardMode
Type: files; Name: "{group}\Uninstall {#OldAppName}.lnk"; Check: IsStandardMode
Type: files; Name: "{autodesktop}\{#OldAppName}.lnk"; Tasks: desktopicon; Check: IsStandardMode

[UninstallDelete]
; In-app update downloads and logs of a standard install (portable installs keep them in electron_cache).
; The folder keeps its RyuSAK name, because older versions' update helper reports to it.
Type: filesandordirs; Name: "{localappdata}\RyuSAK\updates"; Check: IsStandardMode

[Icons]
Name: "{group}\EmuSAK"; Filename: "{app}\{#ExeName}"; WorkingDir: "{app}"; Check: IsStandardMode
Name: "{group}\Uninstall EmuSAK"; Filename: "{uninstallexe}"; Check: IsStandardMode
Name: "{autodesktop}\EmuSAK"; Filename: "{app}\{#ExeName}"; WorkingDir: "{app}"; Tasks: desktopicon; Check: IsStandardMode

[Run]
Filename: "{app}\{#ExeName}"; Description: "Launch EmuSAK"; Flags: nowait postinstall skipifsilent

[Code]
var
  InstallModePage: TInputOptionWizardPage;
  PortableMode: Boolean;

function InitializeSetup: Boolean;
begin
  PortableMode := ExpandConstant('{param:PORTABLE|0}') = '1';
  Result := True;
end;

procedure InitializeWizard;
begin
  InstallModePage := CreateInputOptionPage(
    wpWelcome,
    'Choose install mode',
    'How should EmuSAK store its settings?',
    'Standard install stores settings in your Windows user profile. Portable install stores settings next to EmuSAK in an electron_cache folder, so the folder can be moved or copied.',
    True,
    False
  );
  InstallModePage.Add('Standard install');
  InstallModePage.Add('Portable install');
  InstallModePage.SelectedValueIndex := 0;
  if PortableMode then
    InstallModePage.SelectedValueIndex := 1;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  if CurPageID = InstallModePage.ID then
    PortableMode := InstallModePage.SelectedValueIndex = 1;
  Result := True;
end;

function IsPortableMode: Boolean;
begin
  Result := PortableMode;
end;

function IsStandardMode: Boolean;
begin
  Result := not IsPortableMode;
end;
