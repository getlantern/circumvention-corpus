import base64
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("install-tunnel-token.sh").resolve()
TUNNEL_ID = "12345678-1234-1234-1234-123456789abc"


def connector_token(**overrides):
    body = {"a": "a" * 32, "t": TUNNEL_ID,
            "s": base64.b64encode(b"s" * 32).decode(), **overrides}
    return base64.b64encode(json.dumps(body).encode()).decode()


class TokenInstallTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.work = Path(work.name)
        self.mini = self.work / "mini"
        self.mini.mkdir()
        self.dest = self.mini / ".cloudflared" / "corpus-crawl.token"
        # Run the remote command locally with HOME pointed at a fake mini.
        ssh = self.work / "ssh"
        ssh.write_text('#!/usr/bin/env bash\nfor last; do :; done\n'
                       'HOME="$TEST_MINI" exec bash -c "$last"\n')
        ssh.chmod(0o700)

    def install(self, token):
        return subprocess.run(
            ["bash", SCRIPT, TUNNEL_ID], input=token, text=True,
            cwd=self.work, capture_output=True,
            env={**os.environ, "PATH": f"{self.work}:{os.environ['PATH']}",
                 "TEST_MINI": str(self.mini)},
        ).returncode

    def test_valid_token_installed_private(self):
        token = connector_token()
        self.assertEqual(self.install(token + "\n"), 0)
        self.assertEqual(self.dest.read_text().strip(), token)
        self.assertEqual(stat.S_IMODE(self.dest.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.dest.parent.stat().st_mode), 0o700)
        self.assertEqual(list(self.dest.parent.iterdir()), [self.dest])

    def test_rejects_non_connector_tokens(self):
        self.dest.parent.mkdir()
        self.dest.write_text("existing")
        for bad in ("", "not base64!", "x" * 40,
                    connector_token(t="87654321-1234-1234-1234-123456789abc"),
                    connector_token(a="nothex"),
                    connector_token(s="short"),
                    connector_token(s="!" * 44),
                    connector_token(s=base64.b64encode(b"s" * 31).decode()),
                    base64.b64encode(b'{"a":"' + b"a" * 32 + b'"}{}').decode(),
                    base64.b64encode(json.dumps([1]).encode()).decode()):
            with self.subTest(bad=bad):
                self.dest.write_text("existing")
                self.assertNotEqual(self.install(bad), 0)
                self.assertEqual(self.dest.read_text(), "existing")

    def test_refuses_while_cert_pem_present(self):
        (self.mini / ".cloudflared").mkdir()
        (self.mini / ".cloudflared" / "cert.pem").write_text("origin cert")
        self.assertNotEqual(self.install(connector_token()), 0)
        self.assertFalse(self.dest.exists())


if __name__ == "__main__":
    unittest.main()
