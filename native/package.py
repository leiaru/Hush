#!/usr/bin/env python3
"""Explicit signed packaging/registration; never installs as part of tests/builds."""
import argparse
import datetime as dt
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
HOST = "com.hush.companion"
BROWSERS = {
    "arc": "Library/Application Support/Arc/User Data/NativeMessagingHosts",
    "chrome": "Library/Application Support/Google/Chrome/NativeMessagingHosts",
}


def run(argv):
    return subprocess.run([str(arg) for arg in argv], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout


def origins(ids):
    if not 1 <= len(ids) <= 16 or len(set(ids)) != len(ids) or any(not isinstance(item, str) or not re.fullmatch(r"[a-p]{32}", item) for item in ids):
        raise ValueError("Supply 1–16 distinct, exact Hush extension IDs (32 letters a–p).")
    return [f"chrome-extension://{item}/" for item in ids]


def identifiers(team, bundle):
    if not re.fullmatch(r"[A-Z0-9]{10}", team) or not re.fullmatch(r"[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+", bundle):
        raise ValueError("A valid Apple Team ID and explicit registered bundle ID are required.")
    return f"{team}.{bundle}"


def validate_profile(profile, team, bundle, now=None):
    app_id = identifiers(team, bundle)
    now = now or dt.datetime.now(dt.timezone.utc)
    expires = profile.get("ExpirationDate")
    if not isinstance(expires, dt.datetime):
        raise ValueError("Provisioning profile has no valid expiry.")
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=dt.timezone.utc)
    ent = profile.get("Entitlements", {})
    permitted = ent.get("com.apple.application-identifier", "")
    if permitted not in (app_id, team + ".*") or profile.get("TeamIdentifier") != [team]:
        raise ValueError("Provisioning profile does not authorize this team/app identifier.")
    if expires <= now or profile.get("ProvisionsAllDevices") is not True or "OSX" not in profile.get("Platform", []):
        raise ValueError("An unexpired Developer ID macOS provisioning profile is required.")
    if ent.get("com.apple.security.get-task-allow") or ent.get("get-task-allow"):
        raise ValueError("A debug/development provisioning profile is not accepted.")
    if ent.get("com.apple.developer.team-identifier") != team:
        raise ValueError("Provisioning profile team entitlement does not match.")
    return {"com.apple.application-identifier": app_id, "com.apple.developer.team-identifier": team}


def profile_at(path):
    return plistlib.loads(run(["/usr/bin/security", "cms", "-D", "-i", path]))


def requirement(team):
    identifiers(team, "com.hush.companion")
    return f'anchor apple generic and certificate leaf[subject.OU] = "{team}" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'


def verify(app, team, gatekeeper=True):
    if app.suffix != ".app" or not app.is_dir() or app.is_symlink():
        raise ValueError("Supply an existing, nonsymlink signed .app bundle.")
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    if info.get("CFBundleExecutable") != "HushCompanion":
        raise ValueError("Unexpected companion executable.")
    ent = validate_profile(profile_at(app / "Contents/embedded.provisionprofile"), team, info["CFBundleIdentifier"])
    run(["/usr/bin/codesign", "--verify", "--strict", "--deep", "-R", requirement(team), app])
    signed = plistlib.loads(run(["/usr/bin/codesign", "-d", "--entitlements", ":-", app]))
    if any(signed.get(key) != value for key, value in ent.items()) or signed.get("com.apple.security.get-task-allow"):
        raise ValueError("Companion signing entitlements do not match its profile.")
    allowed = json.loads((app / "Contents/Resources/allowed-origins.json").read_text())
    if not isinstance(allowed, list) or not all(isinstance(item, str) for item in allowed):
        raise ValueError("Invalid signed extension allowlist.")
    ids = [item.removeprefix("chrome-extension://").removesuffix("/") for item in allowed]
    if origins(ids) != allowed:
        raise ValueError("Invalid signed extension allowlist.")
    if gatekeeper:
        run(["/usr/sbin/spctl", "--assess", "--type", "execute", app])
    return allowed


def build(args):
    allowed = origins(args.extension_id)
    if not args.identity.startswith("Developer ID Application:"):
        raise ValueError("A Developer ID Application identity is required; ad-hoc signing is not accepted.")
    profile = Path(args.profile).expanduser().resolve(strict=True)
    entitlements = validate_profile(profile_at(profile), args.team_id, args.bundle_id)
    output = Path(args.output).expanduser().absolute()
    if output.suffix != ".app" or output.exists() or output.is_symlink():
        raise ValueError("Output must be a NEW .app path. Existing apps are never overwritten.")
    run(["/usr/bin/xcrun", "swift", "build", "--package-path", ROOT, "-c", "release"])
    executable = ROOT / ".build/release/HushCompanion"
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="hush-package-", dir=output.parent) as temp:
        app = Path(temp) / output.name
        (app / "Contents/MacOS").mkdir(parents=True)
        (app / "Contents/Resources").mkdir()
        shutil.copy2(executable, app / "Contents/MacOS/HushCompanion")
        shutil.copy2(profile, app / "Contents/embedded.provisionprofile")
        (app / "Contents/Resources/allowed-origins.json").write_text(json.dumps(allowed) + "\n")
        info = {"CFBundleIdentifier": args.bundle_id, "CFBundleExecutable": "HushCompanion", "CFBundleName": "Hush Companion", "CFBundleDisplayName": "Hush Companion", "CFBundlePackageType": "APPL", "CFBundleShortVersionString": "0.4.0", "CFBundleVersion": "1", "LSMinimumSystemVersion": "13.0", "LSUIElement": True}
        (app / "Contents/Info.plist").write_bytes(plistlib.dumps(info))
        (app / "Contents/PkgInfo").write_bytes(b"APPL????")
        ent_path = Path(temp) / "entitlements.plist"
        ent_path.write_bytes(plistlib.dumps(entitlements))
        run(["/usr/bin/codesign", "--force", "--options", "runtime", "--timestamp", "--sign", args.identity, "--entitlements", ent_path, app])
        verify(app, args.team_id, gatekeeper=False)
        app.rename(output)
    print(f"Signed app built: {output}. Not yet notarized or installed.")


def install(args):
    source = Path(args.app).expanduser().absolute()
    allowed = verify(source, args.team_id)
    destination = Path.home() / "Applications/Hush Companion.app"
    manifest = Path.home() / BROWSERS[args.browser] / (HOST + ".json")
    if manifest.exists() or manifest.is_symlink():
        raise ValueError("A host registration already exists. Explicitly unregister it before replacement.")
    if source != destination:
        if destination.exists() or destination.is_symlink():
            raise ValueError("An installed companion already exists. Keep it until you explicitly plan an update.")
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(source, destination)
        verify(destination, args.team_id)
    manifest.parent.mkdir(parents=True, exist_ok=True)
    value = {"name": HOST, "description": "Hush local Touch ID companion", "path": str(destination / "Contents/MacOS/HushCompanion"), "type": "stdio", "allowed_origins": allowed}
    # Publish a complete file atomically and exclusively, even if another installer races.
    fd, temporary = tempfile.mkstemp(prefix=".hush-host-", dir=manifest.parent)
    try:
        with os.fdopen(fd, "w") as file:
            os.fchmod(file.fileno(), 0o600)
            json.dump(value, file, indent=2)
            file.write("\n")
            file.flush(); os.fsync(file.fileno())
        os.link(temporary, manifest)  # Fails rather than overwriting any existing name.
    finally:
        os.unlink(temporary)
    print(f"Registered for {args.browser}: {manifest}. No browser restart or Keychain enrollment was performed.")


def uninstall(args):
    app = Path(args.app).expanduser().absolute()
    manifest = Path.home() / BROWSERS[args.browser] / (HOST + ".json")
    if manifest.is_symlink():
        raise ValueError("Refusing to remove a symlink registration.")
    if not manifest.exists():
        print("No registration found.")
        return
    value = json.loads(manifest.read_text())
    if value.get("name") != HOST or value.get("path") != str(app / "Contents/MacOS/HushCompanion"):
        raise ValueError("Registration does not point to the explicitly supplied companion.")
    manifest.unlink()
    print("Registration removed. App, Keychain items, conversations and backups were NOT deleted. Disable Touch ID in Hush before uninstalling whenever possible.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    pack = commands.add_parser("build")
    for name in ["identity", "profile", "team-id", "bundle-id", "output"]:
        pack.add_argument("--" + name, required=True)
    pack.add_argument("--extension-id", action="append", required=True)
    registration = commands.add_parser("install")
    registration.add_argument("--app", required=True); registration.add_argument("--team-id", required=True)
    registration.add_argument("--browser", choices=BROWSERS, required=True)
    removal = commands.add_parser("unregister")
    removal.add_argument("--app", required=True); removal.add_argument("--browser", choices=BROWSERS, required=True)
    args = parser.parse_args()
    try:
        {"build": build, "install": install, "unregister": uninstall}[args.command](args)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(1, "Companion operation refused: " + str(error) + "\n")


if __name__ == "__main__":
    main()
