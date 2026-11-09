import argparse
import datetime as dt
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("hush_package", Path(__file__).parents[1] / "package.py")
pack = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pack)
TEAM = "TESTTEAM01"
BUNDLE = "com.test.hush"
ID = "a" * 32


def profile():
    return {"ExpirationDate": dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=1), "TeamIdentifier": [TEAM], "ProvisionsAllDevices": True, "Platform": ["OSX"], "Entitlements": {"com.apple.application-identifier": TEAM + "." + BUNDLE, "com.apple.developer.team-identifier": TEAM}}


class PackagingTests(unittest.TestCase):
    def test_exact_origins_only(self):
        self.assertEqual(pack.origins([ID]), [f"chrome-extension://{ID}/"])
        for value in [[], ["*"], [ID, ID], ["q" * 32], [ID + "/"], ["https://chatgpt.com"]]:
            with self.assertRaises(ValueError):
                pack.origins(value)

    def test_profile_must_authorize_app_team_and_distribution(self):
        expected = pack.validate_profile(profile(), TEAM, BUNDLE)
        self.assertEqual(expected["com.apple.application-identifier"], TEAM + "." + BUNDLE)
        for field, value in [("TeamIdentifier", ["OTHERTEAM1"]), ("ProvisionsAllDevices", False), ("Platform", ["iOS"]), ("ExpirationDate", dt.datetime(2000, 1, 1))]:
            changed = profile(); changed[field] = value
            with self.assertRaises(ValueError):
                pack.validate_profile(changed, TEAM, BUNDLE)
        changed = profile(); changed["Entitlements"]["com.apple.security.get-task-allow"] = True
        with self.assertRaises(ValueError):
            pack.validate_profile(changed, TEAM, BUNDLE)
        with self.assertRaises(ValueError):
            pack.validate_profile(profile(), TEAM, "com.different.app")

    def test_no_adhoc_packaging_shortcut(self):
        args = argparse.Namespace(extension_id=[ID], identity="-")
        with patch.object(pack, "run") as run, self.assertRaises(ValueError):
            pack.build(args)
        run.assert_not_called()

    def test_signature_failure_prevents_registration(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            with patch.object(Path, "home", return_value=home), patch.object(pack, "verify", side_effect=ValueError("unsigned")), self.assertRaises(ValueError):
                pack.install(argparse.Namespace(app=str(home / "Fake.app"), team_id=TEAM, browser="arc"))
            self.assertEqual(list(home.iterdir()), [])

    def test_registration_is_explicit_local_and_cannot_overwrite(self):
        # Fake signing verifier + disposable fake app; never real browser files.
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            source = home / "source.app"; (source / "Contents/MacOS").mkdir(parents=True)
            (source / "Contents/MacOS/HushCompanion").write_text("synthetic, not executable")
            args = argparse.Namespace(app=str(source), team_id=TEAM, browser="arc")
            with patch.object(Path, "home", return_value=home), patch.object(pack, "verify", return_value=pack.origins([ID])):
                pack.install(args)
                manifest = home / pack.BROWSERS["arc"] / (pack.HOST + ".json")
                before = manifest.read_bytes(); value = json.loads(before)
                self.assertEqual(value["allowed_origins"], pack.origins([ID]))
                self.assertEqual(value["path"], str(home / "Applications/Hush Companion.app/Contents/MacOS/HushCompanion"))
                self.assertFalse((home / pack.BROWSERS["chrome"]).exists())
                with self.assertRaises(ValueError):
                    pack.install(args)
                self.assertEqual(manifest.read_bytes(), before)
                with self.assertRaises(ValueError):
                    pack.uninstall(argparse.Namespace(app=str(source), browser="arc"))
                pack.uninstall(argparse.Namespace(app=str(home / "Applications/Hush Companion.app"), browser="arc"))
                self.assertFalse(manifest.exists())
                self.assertTrue((home / "Applications/Hush Companion.app").exists())


if __name__ == "__main__":
    unittest.main()
