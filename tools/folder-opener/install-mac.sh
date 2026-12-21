#!/bin/bash
# WorkBenchy folder opener for macOS (per user, no admin rights needed).
# Builds ~/Applications/WorkBenchy Opener.app which handles workbenchy-open: URLs and
# opens the folder in Finder. Only existing FOLDERS are opened.
# Run: bash install-mac.sh      Remove: rm -rf ~/Applications/"WorkBenchy Opener.app"
set -euo pipefail
APP="$HOME/Applications/WorkBenchy Opener.app"
mkdir -p "$HOME/Applications"
SRC=$(mktemp -t wbopen).applescript
cat > "$SRC" <<'EOF'
on open location theURL
	set p to do shell script "printf %s " & quoted form of theURL & " | sed -E 's#^workbenchy-open:(//)?##' | perl -pe 's/%([0-9A-Fa-f]{2})/chr(hex($1))/ge'"
	try
		do shell script "test -d " & quoted form of p
		do shell script "open " & quoted form of p
	on error
		display dialog "Folder not found:" & return & p & return & return & "Set the Mac Schematics path in WorkBenchy (Donor panel, gear button)." buttons {"OK"} default button 1 with title "WorkBenchy"
	end try
end open location
on run
	display dialog "WorkBenchy Opener is installed. The Open folder button in WorkBenchy now opens Finder." buttons {"OK"} default button 1 with title "WorkBenchy"
end run
EOF
rm -rf "$APP"
osacompile -o "$APP" "$SRC"
rm -f "$SRC"
PL="$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string au.housecontrol.workbenchy-opener" "$PL" 2>/dev/null || /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier au.housecontrol.workbenchy-opener" "$PL"
/usr/libexec/PlistBuddy -c "Add :LSBackgroundOnly bool true" "$PL" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes array" "$PL"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0 dict" "$PL"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLName string WorkBenchy open folder" "$PL"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" "$PL"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string workbenchy-open" "$PL"
codesign --force --sign - "$APP" >/dev/null 2>&1 || true
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP"
echo "Installed: $APP (workbenchy-open:)"
