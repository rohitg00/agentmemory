"""Exercise the CLIP worker boundary in CI without PyTorch or model weights."""

import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from PIL import Image

import embed_clip as clip


class ClipTest(unittest.TestCase):
    def test_only_caller_metadata_is_ignored(self):
        for kind in ["text", "imageBase64", "imageRef"]:
            self.assertEqual(clip.clip_input({"_caller_worker_id": "id", kind: "x"}), (kind, "x"))
        for invalid in [None, {}, {"text": ""}, {"imageRef": 1}, {"_caller_worker_id": "id"},
                        {"text": "x", "imageRef": "y"}, {"text": "x", "unknown": 1}]:
            with self.assertRaises(ValueError):
                clip.clip_input(invalid)

    def test_registered_bytes_are_private_and_content_addressed(self):
        worker = Mock()
        worker.trigger.side_effect = [None, None, 1]
        with TemporaryDirectory() as home, patch.dict(os.environ, HOME=home):
            source = Path(home, "source.png")
            Image.new("RGB", (32, 32), "red").save(source)
            ref = Path(clip.register_image(worker, source))
            self.assertEqual(clip.register_image(worker, source), str(ref))
            self.assertEqual(clip.load_reference(ref), source.read_bytes())
            self.assertEqual(ref.stat().st_mode & 0o077, 0)
            self.assertEqual([ref], list(ref.parent.iterdir()))
            self.assertEqual([call.args[0]["function_id"] for call in worker.trigger.call_args_list],
                             ["state::get", "state::set", "state::get"])
            ref.write_bytes(b"changed")
            with self.assertRaises(ValueError):
                clip.load_reference(ref)
            ref.unlink()
            ref.symlink_to(source)
            with self.assertRaises(OSError):
                clip.register_image(worker, source)

    def test_import_does_not_claim_the_inference_worker_name(self):
        with patch.dict(os.environ, AGENTMEMORY_III_URL="ws://localhost", AGENTMEMORY_III_NAMESPACE="test"), \
                patch.object(clip, "register_worker") as register, patch.object(clip, "register_image"), \
                patch("sys.argv", ["embed_clip", "--register", "test.png"]), patch("builtins.print"), \
                patch.object(clip.signal, "signal"):
            clip.main()
            clip.main()
            names = {call.args[1].worker_name for call in register.call_args_list}
            self.assertEqual(len(names), 2)
            self.assertNotIn("agentmemory-clip", names)


if __name__ == "__main__":
    unittest.main()
