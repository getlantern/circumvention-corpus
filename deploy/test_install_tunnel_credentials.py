import base64
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("install-tunnel-credentials.sh").resolve()
TUNNEL_ID = "12345678-1234-1234-1234-123456789abc"


class CredentialInstallTest(unittest.TestCase):
    def setUp(self):
        private_dir = tempfile.TemporaryDirectory()
        self.addCleanup(private_dir.cleanup)
        self.work = Path(private_dir.name)
        self.remote = self.work / "mini"
        self.remote.mkdir()
        self.src = self.work / (TUNNEL_ID + ".json")
        self.dest = self.remote / ".cloudflared" / self.src.name
        self.credential = {
            "AccountTag": "a" * 32,
            "TunnelID": TUNNEL_ID,
            "TunnelSecret": base64.b64encode(b"a" * 32).decode(),
        }
        # Execute the installer's remote commands in an isolated fake mini.
        self.stub("ssh", 'cmd=$(printf "%s" "$2" | sed "s|~/.cloudflared|$TEST_MINI/.cloudflared|g")\nbash -c "$cmd"')
        self.stub("scp", 'dest=${2#afisk@mini:}\nif [[ ${FAIL_SCP:-} ]]; then echo partial > "$dest"; exit 1; fi\ncp "$1" "$dest"')

    def stub(self, name, body):
        path = self.work / name
        path.write_text("#!/usr/bin/env bash\nset -eu\n" + body + "\n")
        path.chmod(0o700)

    def install(self, **env):
        return subprocess.run(
            ["bash", SCRIPT, TUNNEL_ID], cwd=self.work, capture_output=True,
            env={**os.environ, "PATH": f"{self.work}:{os.environ['PATH']}",
                 "TEST_MINI": str(self.remote), **env},
        ).returncode

    def test_valid_json_with_bom_is_normalized_and_installed(self):
        self.src.write_text(json.dumps(self.credential), encoding="utf-8-sig")
        self.assertEqual(self.install(), 0)
        self.assertEqual(json.loads(self.dest.read_text(encoding="utf-8")), self.credential)
        self.assertEqual(stat.S_IMODE(self.dest.stat().st_mode), 0o600)
        self.assertEqual(list(self.work.glob(".corpus-crawl.*")), [])

    def test_invalid_or_interrupted_replacement_preserves_active_credential(self):
        self.dest.parent.mkdir()
        self.dest.write_text("existing")
        short_secret = base64.b64encode(b"a" * 31).decode()
        good = json.dumps(self.credential)
        for invalid in ("", "{}", good + good,
                        json.dumps({**self.credential, "TunnelSecret": short_secret}),
                        json.dumps({**self.credential, "TunnelID": "wrong"})):
            with self.subTest(invalid=invalid):
                self.src.write_text(invalid)
                self.assertNotEqual(self.install(), 0)
                self.assertEqual(self.dest.read_text(), "existing")
        self.src.write_text(good)
        self.assertNotEqual(self.install(FAIL_SCP="yes"), 0)
        self.assertEqual(self.dest.read_text(), "existing")
        self.assertEqual(list(self.dest.parent.iterdir()), [self.dest])
        self.assertEqual(list(self.work.glob(".corpus-crawl.*")), [])


if __name__ == "__main__":
    unittest.main()
