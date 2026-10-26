import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("supervise", Path(__file__).with_name("supervise.py"))
supervise = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervise)
bridge_spec = importlib.util.spec_from_file_location("bridge_supervisor", Path(__file__).with_name("supervise-http-bridge.py"))
bridge_supervisor = importlib.util.module_from_spec(bridge_spec)
bridge_spec.loader.exec_module(bridge_supervisor)


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        supervise.STOP_SIGNAL = 0

    def tearDown(self):
        supervise.STOP_SIGNAL = 0

    def test_listener_probe_is_read_only_and_distinguishes_errors(self):
        with patch.dict(os.environ, {"CODEX_SOCKS_PORT": "12345"}), patch.object(supervise, "run_bounded", return_value=255) as run:
            self.assertEqual(supervise.listener_present(), 255)
        command = run.call_args[0][0]
        self.assertIn("/:12345$/", command[-1])
        self.assertNotIn("kill", command[-1])
        self.assertIn("|| exit 2", command[-1])

    def test_occupied_or_unknown_listener_never_starts_ssh(self):
        for status in (0, 255, 124, 2):
            with self.subTest(status=status), tempfile.TemporaryDirectory() as directory:
                def stop(_seconds):
                    supervise.STOP_SIGNAL = 15
                supervise.STOP_SIGNAL = 0
                with patch.object(supervise, "STATE_DIR", Path(directory)), patch.object(supervise, "publish_tunnel_owner") as publish, patch.object(supervise, "listener_present", return_value=status), patch.object(supervise, "ensure_service"), patch.object(supervise, "wait_retry", side_effect=stop), patch.object(supervise, "watch_owned_tunnel") as owned:
                    self.assertEqual(supervise.watch_tunnel(["ssh"]), 143)
                    owned.assert_not_called()
                    self.assertEqual(publish.call_args_list[0].args[0], "standby" if status == 0 else "unknown")

    def test_free_port_starts_tunnel_then_uses_bounded_backoff(self):
        with tempfile.TemporaryDirectory() as directory:
            delays = []
            def wait(seconds):
                delays.append(seconds)
                if len(delays) == 6:
                    supervise.STOP_SIGNAL = 15
            with patch.object(supervise, "STATE_DIR", Path(directory)), patch.object(supervise, "publish_tunnel_owner"), patch.object(supervise, "listener_present", return_value=1), patch.object(supervise, "watch_owned_tunnel") as owned, patch.object(supervise, "wait_retry", side_effect=wait):
                supervise.watch_tunnel(["ssh"])
                self.assertEqual(owned.call_count, 6)
            self.assertEqual(delays, [5, 10, 20, 40, 60, 60])

    def test_takeover_stops_once_another_owner_binds_port(self):
        with tempfile.TemporaryDirectory() as directory:
            waits = []
            def wait(seconds):
                waits.append(seconds)
                if len(waits) == 2:
                    supervise.STOP_SIGNAL = 15
            with patch.object(supervise, "STATE_DIR", Path(directory)), patch.object(supervise, "publish_tunnel_owner"), patch.object(supervise, "listener_present", side_effect=[1, 0]), patch.object(supervise, "ensure_service"), patch.object(supervise, "watch_owned_tunnel") as owned, patch.object(supervise, "wait_retry", side_effect=wait):
                supervise.watch_tunnel(["ssh"])
                owned.assert_called_once()
            self.assertEqual(waits, [5, 15])

    def test_owner_state_is_private_and_contains_child_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "owner.json"
            with patch.object(supervise, "STATE_DIR", Path(directory)), patch.object(supervise, "TUNNEL_STATE", state):
                supervise.publish_tunnel_owner("owned", 123)
            value = json.loads(state.read_text())
            self.assertEqual(value, {"state": "owned", "supervisorPid": os.getpid(), "sshPid": 123})
            self.assertEqual(state.stat().st_mode & 0o777, 0o600)

    def test_gateway_owner_role_is_explicit(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertNotIn('--gateway-owner', bridge_supervisor.bridge_command()[-1])
        with patch.dict(os.environ, {'CODEX_GATEWAY_MODE': 'owner', 'CODEX_SSH_TARGET': 'control-example'}, clear=True):
            command = bridge_supervisor.bridge_command()
            self.assertEqual(command[-2], 'control-example')
            self.assertTrue(command[-1].endswith(' --gateway-owner'))

    def test_invalid_gateway_role_does_not_start_a_legacy_proxy(self):
        with patch.dict(os.environ, {'CODEX_GATEWAY_MODE': 'invalid'}, clear=True):
            with self.assertRaises(ValueError):
                bridge_supervisor.bridge_command()


if __name__ == "__main__":
    unittest.main()
